/**
 * The two Hershey engines, sharing one network evaluation and PUCT search.
 *
 * Prime Hershey (1700): opening book and fianchetto guard, 100-node search
 * blended with a 1-node aggressive style prior, softmax sampling (tau = 0.5).
 *
 * Martian Hershey (2200): Polyglot book for 24 plies, then a 30-node search
 * playing the most-visited move.
 */
import { isClearChoice } from "./encoding";
import { Chess, type Move } from "chess.js";
import * as ort from "onnxruntime-web/wasm";
import {
  encodeLc0Planes,
  LC0_POLICY_SOFTMAX_TEMP,
  type Lc0BoardSnapshot,
  uciToLc0PolicyIndex,
} from "./lc0Encoding";
import { lookupPolyglotBookMove } from "./polyglot";

export interface PrimeHersheyBookEntry {
  readonly move: string;
  readonly weight?: number;
  readonly tag?: string;
}

export type PrimeHersheyBook = Record<string, readonly PrimeHersheyBookEntry[]>;

export interface PrimeHersheySessions {
  readonly baseSession: ort.InferenceSession;
  readonly styleSession: ort.InferenceSession;
  readonly book: PrimeHersheyBook;
}

export interface PrimeHersheyMoveResult {
  readonly uci: string;
  readonly san: string;
  readonly value: number;
  readonly clear?: boolean;
}

const STARTPOS_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

// Tuned centaur parameters
const STYLE_WEIGHT = 0.35;
const AGGRESSION = 1.17;
const TEMPERATURE = 0.5;
const CANDIDATE_COUNT = 8;
const MIN_CAND_PROB = 0.02;
const STYLE_EPS = 1e-4;
const BASE_MCTS_NODES = 70;
const CPUCT = 1.745;
const FPU_REDUCTION = 0.33;

const PIECE_VAL: Record<string, number> = {
  P: 1,
  N: 3,
  B: 3,
  R: 5,
  Q: 9,
  K: 100,
};

const KNIGHT_D: readonly (readonly [number, number])[] = [
  [-2, -1], [-2, 1], [-1, -2], [-1, 2],
  [1, -2], [1, 2], [2, -1], [2, 1],
];
const KING_D: readonly (readonly [number, number])[] = [
  [-1, -1], [-1, 0], [-1, 1], [0, -1],
  [0, 1], [1, -1], [1, 0], [1, 1],
];
const BISHOP_D: readonly (readonly [number, number])[] = [
  [-1, -1], [-1, 1], [1, -1], [1, 1],
];
const ROOK_D: readonly (readonly [number, number])[] = [
  [-1, 0], [1, 0], [0, -1], [0, 1],
];

function parseSq(s: string): [number, number] {
  return [s.charCodeAt(0) - 97, Number(s[1]) - 1];
}

function sqIdx(f: number, r: number): number {
  return (r << 3) | f;
}

function moveToUci(m: Move): string {
  return `${m.from}${m.to}${m.promotion ?? ""}`;
}

function isCastlingMove(m: Move): boolean {
  return m.isKingsideCastle() || m.isQueensideCastle();
}

/**
 * Lightweight 64-square board mirror for SEE, king-ring attacks, and fianchetto safety.
 * Indexed as rank * 8 + file (rank 0 = '1', file 0 = 'a').
 */
class MiniBoard {
  squares: (string | null)[] = new Array(64).fill(null);
  turn: "w" | "b" = "w";
  epSq: number | null = null;
  castling = "-";
  halfmove = 0;

  constructor(fen: string = STARTPOS_FEN) {
    this.setFen(fen);
  }

  copy(): MiniBoard {
    const b = Object.create(MiniBoard.prototype) as MiniBoard;
    b.squares = this.squares.slice();
    b.turn = this.turn;
    b.epSq = this.epSq;
    b.castling = this.castling;
    b.halfmove = this.halfmove;
    return b;
  }

  setFen(fen: string): void {
    const parts = fen.split(" ");
    const boardPart = parts[0];
    this.turn = parts[1] === "b" ? "b" : "w";
    this.castling = parts[2] ?? "-";
    const ep = parts[3] ?? "-";
    this.epSq = ep !== "-" ? sqIdx(...parseSq(ep)) : null;
    this.halfmove = parts[4] ? Number(parts[4]) : 0;
    this.squares.fill(null);

    const rows = boardPart.split("/");
    for (let rIdx = 0; rIdx < 8; rIdx++) {
      const r = 7 - rIdx;
      let f = 0;
      for (const ch of rows[rIdx]) {
        if (ch >= "1" && ch <= "8") {
          f += Number(ch);
        } else {
          this.squares[sqIdx(f, r)] = ch;
          f++;
        }
      }
    }
  }

  pushUci(uci: string): { captured: string | null; wasEp: boolean } {
    const [f1, r1] = parseSq(uci.slice(0, 2));
    const [f2, r2] = parseSq(uci.slice(2, 4));
    const promo = uci.length > 4 ? uci[4].toLowerCase() : null;
    const s1 = sqIdx(f1, r1);
    const s2 = sqIdx(f2, r2);
    const piece = this.squares[s1];
    if (!piece) return { captured: null, wasEp: false };

    const isWhite = piece === piece.toUpperCase();
    const pt = piece.toUpperCase();
    let captured = this.squares[s2];
    let wasEp = false;

    if (pt === "P" && s2 === this.epSq && captured === null) {
      const capR = isWhite ? r2 - 1 : r2 + 1;
      captured = this.squares[sqIdx(f2, capR)];
      this.squares[sqIdx(f2, capR)] = null;
      wasEp = true;
    }

    this.squares[s1] = null;
    this.squares[s2] = promo
      ? isWhite
        ? promo.toUpperCase()
        : promo.toLowerCase()
      : piece;

    if (pt === "K" && Math.abs(f2 - f1) === 2) {
      if (f2 === 6) {
        this.squares[sqIdx(5, r1)] = this.squares[sqIdx(7, r1)];
        this.squares[sqIdx(7, r1)] = null;
      } else if (f2 === 2) {
        this.squares[sqIdx(3, r1)] = this.squares[sqIdx(0, r1)];
        this.squares[sqIdx(0, r1)] = null;
      }
    }

    if (pt === "P" && Math.abs(r2 - r1) === 2) {
      this.epSq = sqIdx(f1, (r1 + r2) >> 1);
    } else {
      this.epSq = null;
    }

    if (this.castling !== "-") {
      let c = this.castling;
      if (piece === "K") c = c.replace("K", "").replace("Q", "");
      else if (piece === "k") c = c.replace("k", "").replace("q", "");
      if (s1 === 0 || s2 === 0) c = c.replace("Q", "");
      if (s1 === 7 || s2 === 7) c = c.replace("K", "");
      if (s1 === 56 || s2 === 56) c = c.replace("q", "");
      if (s1 === 63 || s2 === 63) c = c.replace("k", "");
      this.castling = c || "-";
    }

    this.halfmove = pt === "P" || captured !== null ? 0 : this.halfmove + 1;
    this.turn = this.turn === "w" ? "b" : "w";
    return { captured, wasEp };
  }

  kingSq(color: "w" | "b"): number | null {
    const target = color === "w" ? "K" : "k";
    for (let i = 0; i < 64; i++) {
      if (this.squares[i] === target) return i;
    }
    return null;
  }

  attackersOf(color: "w" | "b", targetSq: number): number[] {
    const tf = targetSq & 7;
    const tr = targetSq >> 3;
    const wantWhite = color === "w";
    const res: number[] = [];
    const sqArr = this.squares;

    const pr = wantWhite ? tr - 1 : tr + 1;
    const pawnCh = wantWhite ? "P" : "p";
    if (pr >= 0 && pr < 8) {
      for (const df of [-1, 1]) {
        const pf = tf + df;
        if (pf >= 0 && pf < 8) {
          const idx = (pr << 3) | pf;
          if (sqArr[idx] === pawnCh) res.push(idx);
        }
      }
    }

    const knightCh = wantWhite ? "N" : "n";
    for (const [df, dr] of KNIGHT_D) {
      const nf = tf + df;
      const nr = tr + dr;
      if (nf >= 0 && nf < 8 && nr >= 0 && nr < 8) {
        const idx = (nr << 3) | nf;
        if (sqArr[idx] === knightCh) res.push(idx);
      }
    }

    const kingCh = wantWhite ? "K" : "k";
    for (const [df, dr] of KING_D) {
      const nf = tf + df;
      const nr = tr + dr;
      if (nf >= 0 && nf < 8 && nr >= 0 && nr < 8) {
        const idx = (nr << 3) | nf;
        if (sqArr[idx] === kingCh) res.push(idx);
      }
    }

    const bCh = wantWhite ? "B" : "b";
    const qCh = wantWhite ? "Q" : "q";
    for (const [df, dr] of BISHOP_D) {
      let nf = tf + df;
      let nr = tr + dr;
      while (nf >= 0 && nf < 8 && nr >= 0 && nr < 8) {
        const idx = (nr << 3) | nf;
        const p = sqArr[idx];
        if (p !== null) {
          if (p === bCh || p === qCh) res.push(idx);
          break;
        }
        nf += df;
        nr += dr;
      }
    }

    const rCh = wantWhite ? "R" : "r";
    for (const [df, dr] of ROOK_D) {
      let nf = tf + df;
      let nr = tr + dr;
      while (nf >= 0 && nf < 8 && nr >= 0 && nr < 8) {
        const idx = (nr << 3) | nf;
        const p = sqArr[idx];
        if (p !== null) {
          if (p === rCh || p === qCh) res.push(idx);
          break;
        }
        nf += df;
        nr += dr;
      }
    }

    return res;
  }

  private lva(color: "w" | "b", targetSq: number): number | null {
    const opp: "w" | "b" = color === "w" ? "b" : "w";
    let bestSq: number | null = null;
    let bestVal = 10_000;
    for (const aSq of this.attackersOf(color, targetSq)) {
      const p = this.squares[aSq];
      if (!p) continue;
      const pt = p.toUpperCase();
      if (pt === "K" && this.attackersOf(opp, targetSq).length > 0) continue;
      const v = PIECE_VAL[pt];
      if (v < bestVal) {
        bestVal = v;
        bestSq = aSq;
      }
    }
    return bestSq;
  }

  seeAfterMove(uci: string): number {
    const [f1, r1] = parseSq(uci.slice(0, 2));
    const [f2, r2] = parseSq(uci.slice(2, 4));
    const promo = uci.length > 4 ? uci[4].toUpperCase() : null;
    const s1 = sqIdx(f1, r1);
    const s2 = sqIdx(f2, r2);
    const moving = this.squares[s1];
    if (!moving) return 0;

    const b = this.copy();
    const { captured } = b.pushUci(uci);
    let capturedVal = captured !== null ? PIECE_VAL[captured.toUpperCase()] : 0;
    let curVal: number;
    if (promo) {
      capturedVal += PIECE_VAL[promo] - PIECE_VAL.P;
      curVal = PIECE_VAL[promo];
    } else {
      curVal = PIECE_VAL[moving.toUpperCase()];
    }

    const capSeq: number[] = [capturedVal];
    while (true) {
      const side = b.turn;
      const attSq = b.lva(side, s2);
      if (attSq === null) break;
      const attPiece = b.squares[attSq];
      if (!attPiece) break;
      capSeq.push(curVal);
      curVal = PIECE_VAL[attPiece.toUpperCase()];
      b.squares[attSq] = null;
      b.squares[s2] = attPiece;
      b.turn = side === "w" ? "b" : "w";
      if (attPiece.toUpperCase() === "K") break;
    }

    let val = 0;
    for (let i = capSeq.length - 1; i > 0; i--) {
      val = Math.max(0, capSeq[i] - val);
    }
    return capSeq[0] - val;
  }

  private hasLegalEp(): boolean {
    if (this.epSq === null) return false;
    const epF = this.epSq & 7;
    const epR = this.epSq >> 3;
    const us = this.turn;
    const them: "w" | "b" = us === "w" ? "b" : "w";
    const ourPawn = us === "w" ? "P" : "p";
    const srcR = us === "w" ? epR - 1 : epR + 1;
    if (srcR < 0 || srcR >= 8) return false;
    for (const df of [-1, 1]) {
      const sf = epF + df;
      if (sf < 0 || sf >= 8) continue;
      if (this.squares[sqIdx(sf, srcR)] !== ourPawn) continue;
      const b2 = this.copy();
      const uci = `${String.fromCharCode(97 + sf)}${srcR + 1}${String.fromCharCode(97 + epF)}${epR + 1}`;
      b2.pushUci(uci);
      const ok = b2.kingSq(us);
      if (ok !== null && b2.attackersOf(them, ok).length === 0) return true;
    }
    return false;
  }

  toEpdFen(): string {
    const rows: string[] = [];
    for (let r = 7; r >= 0; r--) {
      let empty = 0;
      let row = "";
      for (let f = 0; f < 8; f++) {
        const p = this.squares[sqIdx(f, r)];
        if (p === null) {
          empty++;
        } else {
          if (empty > 0) {
            row += String(empty);
            empty = 0;
          }
          row += p;
        }
      }
      if (empty > 0) row += String(empty);
      rows.push(row);
    }
    const ep =
      this.hasLegalEp() && this.epSq !== null
        ? `${String.fromCharCode(97 + (this.epSq & 7))}${1 + (this.epSq >> 3)}`
        : "-";
    return `${rows.join("/")} ${this.turn} ${this.castling} ${ep}`;
  }

  isAttackingMove(uci: string): boolean {
    const us = this.turn;
    const them: "w" | "b" = us === "w" ? "b" : "w";
    const [f1, r1] = parseSq(uci.slice(0, 2));
    const [f2, r2] = parseSq(uci.slice(2, 4));
    const s1 = sqIdx(f1, r1);
    const s2 = sqIdx(f2, r2);
    const moving = this.squares[s1];
    if (!moving) return false;

    const isCapture =
      this.squares[s2] !== null || (moving.toUpperCase() === "P" && s2 === this.epSq);

    const b2 = this.copy();
    b2.pushUci(uci);

    // 1. Check
    const oppK = b2.kingSq(them);
    if (oppK !== null && b2.attackersOf(us, oppK).length > 0) {
      return true;
    }

    let pawnStorm = false;
    let kingRingAdd = false;
    let nearKingCap = false;

    if (oppK !== null) {
      const okF = oppK & 7;
      const okR = oppK >> 3;
      if (isCapture && Math.max(Math.abs(f2 - okF), Math.abs(r2 - okR)) <= 2) {
        nearKingCap = true;
      }

      // 3. Pawn storm into opponent's half within 2 files of enemy king
      if (moving.toUpperCase() === "P" && Math.abs(f2 - okF) <= 2) {
        if ((us === "w" && r2 >= 4) || (us === "b" && r2 <= 3)) {
          pawnStorm = true;
        }
      }

      // 4. Adds an attacker to the 8 squares around enemy king
      let before = 0;
      let after = 0;
      for (const [df, dr] of KING_D) {
        const nf = okF + df;
        const nr = okR + dr;
        if (nf >= 0 && nf < 8 && nr >= 0 && nr < 8) {
          const sq = (nr << 3) | nf;
          before += this.attackersOf(us, sq).length;
          after += b2.attackersOf(us, sq).length;
        }
      }
      kingRingAdd = after > before;
    }

    if (pawnStorm || kingRingAdd) return true;

    // 2. Tightened sacrifice: SEE <= -1 AND capture near enemy king
    if (nearKingCap && this.seeAfterMove(uci) <= -1) {
      return true;
    }

    return false;
  }

  isFianchettoSafe(uci: string, side: "w" | "b"): boolean {
    const opp: "w" | "b" = side === "w" ? "b" : "w";
    const [f1, r1] = parseSq(uci.slice(0, 2));
    const [f2, r2] = parseSq(uci.slice(2, 4));
    const s1 = sqIdx(f1, r1);
    const s2 = sqIdx(f2, r2);
    const expectedBishop = side === "w" ? "B" : "b";
    if (this.squares[s1] !== expectedBishop || this.squares[s2] !== null) {
      return false;
    }

    const ourK = this.kingSq(side);
    if (ourK === null || this.attackersOf(opp, ourK).length > 0) {
      return false;
    }

    const b2 = this.copy();
    b2.pushUci(uci);
    const ourK2 = b2.kingSq(side);
    if (ourK2 === null || b2.attackersOf(opp, ourK2).length > 0) {
      return false;
    }

    if (b2.attackersOf(opp, s2).length > 0 && this.seeAfterMove(uci) < 0) {
      return false;
    }

    // Guard against long-diagonal Q/B battery traps (e.g. 1. e4 b6 2. Qf3 aiming at b7)
    const df = 1;
    const dr = side === "w" ? 1 : -1;
    const enemyQ = side === "w" ? "q" : "Q";
    const enemyB = side === "w" ? "b" : "B";
    let nf = f2 + df;
    let nr = r2 + dr;
    while (nf >= 0 && nf < 8 && nr >= 0 && nr < 8) {
      const p = b2.squares[sqIdx(nf, nr)];
      if (p === enemyQ || p === enemyB) return false;
      nf += df;
      nr += dr;
    }

    return true;
  }
}

function positionKeyFromBoard(b: MiniBoard): string {
  return b.toEpdFen();
}

/**
 * Reconstruct the 8-ply board history (with repetition counts) from moveHistory + target fen.
 */
function buildHistoryState(
  fen: string,
  moveHistory?: readonly string[]
): {
  snapshots: Lc0BoardSnapshot[];
  currentBoard: MiniBoard;
  startedFromStartpos: boolean;
  uciHistory: string[];
  posCounts: Map<string, number>;
} {
  const posCounts = new Map<string, number>();

  if (moveHistory && moveHistory.length >= 0) {
    const replay = new MiniBoard(STARTPOS_FEN);
    const snaps: Lc0BoardSnapshot[] = [];
    const k0 = positionKeyFromBoard(replay);
    posCounts.set(k0, 1);
    snaps.push({ squares: replay.squares.slice(), repetitions: 0 });

    let valid = true;
    for (const uci of moveHistory) {
      if (uci.length < 4) {
        valid = false;
        break;
      }
      replay.pushUci(uci);
      const k = positionKeyFromBoard(replay);
      const prev = posCounts.get(k) ?? 0;
      posCounts.set(k, prev + 1);
      snaps.push({ squares: replay.squares.slice(), repetitions: prev });
    }

    // Verify replayed board matches target FEN's piece placement + turn
    const target = new MiniBoard(fen);
    if (valid && replay.turn === target.turn && replay.toEpdFen().split(" ")[0] === target.toEpdFen().split(" ")[0]) {
      return {
        snapshots: snaps.slice(-8),
        currentBoard: target,
        startedFromStartpos: true,
        uciHistory: [...moveHistory],
        posCounts,
      };
    }
  }

  // Fallback: single FEN without full history
  const currentBoard = new MiniBoard(fen);
  const k = positionKeyFromBoard(currentBoard);
  posCounts.set(k, 1);
  return {
    snapshots: [{ squares: currentBoard.squares.slice(), repetitions: 0 }],
    currentBoard,
    startedFromStartpos: fen.startsWith("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -"),
    uciHistory: [],
    posCounts,
  };
}

function lookupBookMove(
  board: MiniBoard,
  legalMoves: readonly Move[],
  book: PrimeHersheyBook,
  startedFromStartpos: boolean
): Move | null {
  if (!startedFromStartpos) return null;
  const key = board.toEpdFen();
  const entries = book[key];
  if (!entries || entries.length === 0) return null;

  const legalByUci = new Map(legalMoves.map((m) => [moveToUci(m), m]));
  const legalEntries: { move: Move; weight: number }[] = [];
  for (const e of entries) {
    const m = legalByUci.get(e.move);
    if (m) {
      legalEntries.push({ move: m, weight: Math.max(1, Math.floor(e.weight ?? 1)) });
    }
  }
  if (legalEntries.length === 0) return null;
  if (legalEntries.length === 1 || TEMPERATURE <= 0) {
    legalEntries.sort((a, b) => b.weight - a.weight);
    return legalEntries[0].move;
  }

  let totalWeight = 0;
  for (const e of legalEntries) totalWeight += e.weight;
  let r = Math.random() * totalWeight;
  for (const e of legalEntries) {
    r -= e.weight;
    if (r <= 0) return e.move;
  }
  return legalEntries[legalEntries.length - 1].move;
}

function forcedNimzoOwenMove(
  board: MiniBoard,
  legalMoves: readonly Move[],
  startedFromStartpos: boolean,
  uciHistory: readonly string[]
): Move | null {
  if (!startedFromStartpos) return null;
  const ply = uciHistory.length;
  let targetUci: string | null = null;

  if (ply === 0 && board.turn === "w") {
    targetUci = "b2b3";
  } else if (ply === 1 && board.turn === "b") {
    targetUci = "b7b6";
  } else if (ply === 2 && board.turn === "w" && uciHistory[0] === "b2b3") {
    if (board.isFianchettoSafe("c1b2", "w")) targetUci = "c1b2";
  } else if (ply === 3 && board.turn === "b" && uciHistory[1] === "b7b6") {
    if (board.isFianchettoSafe("c8b7", "b")) targetUci = "c8b7";
  }

  if (!targetUci) return null;
  return legalMoves.find((m) => moveToUci(m) === targetUci) ?? null;
}

async function evaluateNet(
  session: ort.InferenceSession,
  planes: Float32Array,
  legalMoves: readonly Move[],
  isBlack: boolean
): Promise<{ priors: Map<string, number>; value: number }> {
  const inputTensor = new ort.Tensor("float32", planes, [1, 112, 8, 8]);
  const outputs = await session.run({ input: inputTensor });
  const logits = outputs.policy.data as Float32Array;
  const valArr = outputs.value.data as Float32Array;
  const value = Number(valArr[0] ?? 0);

  const raw: { uci: string; z: number }[] = [];
  let maxZ = -Infinity;
  for (const m of legalMoves) {
    const uci = moveToUci(m);
    const idx = uciToLc0PolicyIndex(uci, isBlack, isCastlingMove(m));
    const z = idx >= 0 ? logits[idx] / LC0_POLICY_SOFTMAX_TEMP : -10.0;
    if (z > maxZ) maxZ = z;
    raw.push({ uci, z });
  }

  let sumExp = 0;
  const exps = new Float64Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    const e = Math.exp(raw[i].z - maxZ);
    exps[i] = e;
    sumExp += e;
  }

  const priors = new Map<string, number>();
  for (let i = 0; i < raw.length; i++) {
    priors.set(raw[i].uci, sumExp > 0 ? exps[i] / sumExp : 1 / raw.length);
  }
  return { priors, value };
}

// --- 100-Node PUCT MCTS on Prime Hershey Base (Maia-1900) ---

interface MctsNode {
  fen: string;
  uciFromParent: string | null;
  prior: number;
  visits: number;
  valueSum: number; // from this node's side-to-move perspective
  expanded: boolean;
  terminalValue: number | null; // if terminal, value from this node's STM perspective
  children: MctsNode[];
  boardSnapshot: Lc0BoardSnapshot;
  castling: string;
  halfmove: number;
  turn: "w" | "b";
}

function createNode(
  fen: string,
  uciFromParent: string | null,
  prior: number,
  board: MiniBoard,
  repetitions: number
): MctsNode {
  return {
    fen,
    uciFromParent,
    prior,
    visits: 0,
    valueSum: 0,
    expanded: false,
    terminalValue: null,
    children: [],
    boardSnapshot: { squares: board.squares.slice(), repetitions },
    castling: board.castling,
    halfmove: board.halfmove,
    turn: board.turn,
  };
}

function selectPuctChild(node: MctsNode): MctsNode {
  const parentN = Math.max(1, node.visits);
  const sqrtParent = Math.sqrt(parentN);
  const parentQ = node.visits > 0 ? node.valueSum / node.visits : 0;

  let visitedPriorSum = 0;
  for (const c of node.children) {
    if (c.visits > 0) visitedPriorSum += c.prior;
  }
  const fpuValue = parentQ - FPU_REDUCTION * Math.sqrt(visitedPriorSum);

  let bestChild = node.children[0];
  let bestScore = -Infinity;

  for (const child of node.children) {
    // Child valueSum is from child's STM perspective; negate for parent's perspective
    const q = child.visits > 0 ? -(child.valueSum / child.visits) : fpuValue;
    const u = (CPUCT * child.prior * sqrtParent) / (1 + child.visits);
    const score = q + u;
    if (score > bestScore) {
      bestScore = score;
      bestChild = child;
    }
  }
  return bestChild;
}

async function runBaseMcts(
  baseSession: ort.InferenceSession,
  rootFen: string,
  rootBoard: MiniBoard,
  baseSnapshots: readonly Lc0BoardSnapshot[],
  basePosCounts: ReadonlyMap<string, number>,
  fillEmptyHistory: boolean,
  nodes: number
): Promise<{ visitPolicy: Map<string, number>; rootValue: number }> {
  const rootSnap = baseSnapshots[baseSnapshots.length - 1];
  const root = createNode(rootFen, null, 1.0, rootBoard, rootSnap.repetitions);

  for (let sim = 0; sim < nodes; sim++) {
    const path: MctsNode[] = [root];
    const pathSnaps: Lc0BoardSnapshot[] = [...baseSnapshots];
    let cur = root;

    // 1. Selection
    while (cur.expanded && cur.terminalValue === null && cur.children.length > 0) {
      cur = selectPuctChild(cur);
      path.push(cur);
      pathSnaps.push(cur.boardSnapshot);
    }

    // 2. Expansion & Evaluation
    let leafValue: number;
    if (cur.terminalValue !== null) {
      leafValue = cur.terminalValue;
    } else {
      const chess = new Chess(cur.fen);
      if (chess.isCheckmate()) {
        // Side to move is checkmated
        cur.terminalValue = -1.0;
        cur.expanded = true;
        leafValue = -1.0;
      } else if (chess.isDraw() || cur.boardSnapshot.repetitions >= 2) {
        cur.terminalValue = 0.0;
        cur.expanded = true;
        leafValue = 0.0;
      } else {
        const legalMoves = chess.moves({ verbose: true });
        if (legalMoves.length === 0) {
          cur.terminalValue = 0.0;
          cur.expanded = true;
          leafValue = 0.0;
        } else {
          const planes = encodeLc0Planes(
            pathSnaps.slice(-8),
            cur.turn,
            cur.castling,
            cur.halfmove,
            fillEmptyHistory && path.length === 1
          );
          const { priors, value } = await evaluateNet(
            baseSession,
            planes,
            legalMoves,
            cur.turn === "b"
          );
          leafValue = value;
          cur.expanded = true;

          // Build child nodes lazily
          const parentMini = new MiniBoard(cur.fen);
          for (const m of legalMoves) {
            const uci = moveToUci(m);
            chess.move(m);
            const childFen = chess.fen();
            chess.undo();

            const childMini = parentMini.copy();
            childMini.pushUci(uci);
            const cKey = positionKeyFromBoard(childMini);
            const priorCount = basePosCounts.get(cKey) ?? 0;

            cur.children.push(
              createNode(childFen, uci, priors.get(uci) ?? 0, childMini, priorCount)
            );
          }
        }
      }
    }

    // 3. Backpropagation
    let v = leafValue;
    for (let i = path.length - 1; i >= 0; i--) {
      path[i].visits += 1;
      path[i].valueSum += v;
      v = -v;
    }
  }

  const visitPolicy = new Map<string, number>();
  let totalChildVisits = 0;
  for (const child of root.children) {
    totalChildVisits += child.visits;
  }

  if (totalChildVisits > 0) {
    for (const child of root.children) {
      if (child.uciFromParent && child.visits > 0) {
        visitPolicy.set(child.uciFromParent, child.visits / totalChildVisits);
      }
    }
  } else {
    for (const child of root.children) {
      if (child.uciFromParent) {
        visitPolicy.set(child.uciFromParent, child.prior);
      }
    }
  }

  const rootValue = root.visits > 0 ? root.valueSum / root.visits : 0;
  return { visitPolicy, rootValue };
}

export async function selectPrimeHersheyMove(
  sessions: PrimeHersheySessions,
  fen: string,
  moveHistory?: readonly string[]
): Promise<PrimeHersheyMoveResult> {
  const chess = new Chess(fen);
  const legalMoves = chess.moves({ verbose: true });
  if (legalMoves.length === 0) {
    throw new Error("No legal moves available for Prime Hershey");
  }
  if (legalMoves.length === 1) {
    const only = legalMoves[0];
    return { uci: moveToUci(only), san: only.san, value: 0 };
  }

  const { snapshots, currentBoard, startedFromStartpos, uciHistory, posCounts } =
    buildHistoryState(fen, moveHistory);

  // 1. Opening book lookup
  const bookHit = lookupBookMove(
    currentBoard,
    legalMoves,
    sessions.book,
    startedFromStartpos
  );
  if (bookHit) {
    return { uci: moveToUci(bookHit), san: bookHit.san, value: 0 };
  }

  // 2. Forced Nimzo-Larsen / Owen's Defense fallback
  const forcedHit = forcedNimzoOwenMove(
    currentBoard,
    legalMoves,
    startedFromStartpos,
    uciHistory
  );
  if (forcedHit) {
    return { uci: moveToUci(forcedHit), san: forcedHit.san, value: 0 };
  }

  const fillEmptyHistory = !startedFromStartpos && snapshots.length === 1;
  const rootPlanes = encodeLc0Planes(
    snapshots,
    currentBoard.turn,
    currentBoard.castling,
    currentBoard.halfmove,
    fillEmptyHistory
  );

  // 3. Base 100-node PUCT MCTS + 1-node Style prior (sequential for WASM thread safety)
  const { visitPolicy, rootValue } = await runBaseMcts(
    sessions.baseSession,
    fen,
    currentBoard,
    snapshots,
    posCounts,
    fillEmptyHistory,
    BASE_MCTS_NODES
  );
  const styleResult = await evaluateNet(
    sessions.styleSession,
    rootPlanes,
    legalMoves,
    currentBoard.turn === "b"
  );

  // 4. Filter top base candidates and compute log-linear blend + tightened attack bonus
  const sortedBase = Array.from(visitPolicy.entries()).sort((a, b) => b[1] - a[1]);
  let kept = sortedBase
    .filter(([, p]) => p >= MIN_CAND_PROB)
    .slice(0, CANDIDATE_COUNT);
  if (kept.length === 0) {
    kept = sortedBase.slice(0, 1);
  }

  const legalByUci = new Map(legalMoves.map((m) => [moveToUci(m), m]));
  const scored: { move: Move; uci: string; score: number }[] = [];

  for (const [uci, pm] of kept) {
    const moveObj = legalByUci.get(uci);
    if (!moveObj) continue;
    const atk = currentBoard.isAttackingMove(uci) ? 1.0 : 0.0;
    const lpBase = Math.log(Math.max(pm, STYLE_EPS));
    const ps = styleResult.priors.get(uci) ?? 0.0;
    const lpStyle = Math.log(Math.max(ps, STYLE_EPS));
    const score =
      (1.0 - STYLE_WEIGHT) * lpBase + STYLE_WEIGHT * lpStyle + AGGRESSION * atk;
    scored.push({ move: moveObj, uci, score });
  }

  if (scored.length === 0) {
    const fallback = legalMoves[0];
    return { uci: moveToUci(fallback), san: fallback.san, value: rootValue };
  }

  // 5. Softmax sampling with temperature = 0.5
  let chosen = scored[0];
  if (TEMPERATURE <= 0 || scored.length === 1) {
    chosen = scored.reduce((best, cur) => (cur.score > best.score ? cur : best));
  } else {
    const logits = scored.map((x) => x.score / TEMPERATURE);
    const maxLogit = Math.max(...logits);
    const weights = logits.map((z) => Math.exp(z - maxLogit));
    const total = weights.reduce((a, b) => a + b, 0);
    let r = Math.random() * total;
    chosen = scored[scored.length - 1];
    for (let i = 0; i < scored.length; i++) {
      r -= weights[i];
      if (r <= 0) {
        chosen = scored[i];
        break;
      }
    }
  }

  return {
    uci: chosen.uci,
    san: chosen.move.san,
    value: rootValue,
    clear: isClearChoice([...visitPolicy.values()], visitPolicy.get(chosen.uci) ?? 0),
  };
}

// ----- Martian Hershey -----

export interface MartianHersheyAssets {
  readonly session: ort.InferenceSession;
  readonly book: Uint8Array | null;
}

export interface MartianHersheyMoveResult {
  readonly uci: string;
  readonly san: string;
  readonly value: number;
  readonly clear?: boolean;
}

const MAX_BOOK_PLIES = 24;
const MARTIAN_MCTS_NODES = 30;
function boardToSquares(chess: Chess): (string | null)[] {
  const squares: (string | null)[] = new Array(64).fill(null);
  const board = chess.board();
  for (let r = 0; r < 8; r++) {
    const rank = 7 - r;
    for (let f = 0; f < 8; f++) {
      const cell = board[r][f];
      if (!cell) continue;
      squares[(rank << 3) | f] =
        cell.color === "w" ? cell.type.toUpperCase() : cell.type;
    }
  }
  return squares;
}

function epdKey(fen: string): string {
  const parts = fen.split(" ");
  return `${parts[0]} ${parts[1]} ${parts[2]} ${parts[3]}`;
}

function buildHistory(
  fen: string,
  moveHistory?: readonly string[]
): {
  snapshots: Lc0BoardSnapshot[];
  posCounts: Map<string, number>;
  startedFromStartpos: boolean;
  plyCount: number;
} {
  const posCounts = new Map<string, number>();

  if (moveHistory) {
    const replay = new Chess();
    const snaps: Lc0BoardSnapshot[] = [];
    const k0 = epdKey(replay.fen());
    posCounts.set(k0, 1);
    snaps.push({ squares: boardToSquares(replay), repetitions: 0 });

    let valid = true;
    for (const uci of moveHistory) {
      if (uci.length < 4) {
        valid = false;
        break;
      }
      try {
        replay.move({
          from: uci.slice(0, 2),
          to: uci.slice(2, 4),
          promotion: uci.length > 4 ? uci[4] : undefined,
        });
      } catch {
        // Santa's gift changes the board, so later moves may not replay.
        valid = false;
        break;
      }
      const k = epdKey(replay.fen());
      const prev = posCounts.get(k) ?? 0;
      posCounts.set(k, prev + 1);
      snaps.push({ squares: boardToSquares(replay), repetitions: prev });
    }

    if (
      valid &&
      replay.fen().split(" ")[0] === fen.split(" ")[0] &&
      replay.turn() === (fen.split(" ")[1] === "b" ? "b" : "w")
    ) {
      return {
        snapshots: snaps.slice(-8),
        posCounts,
        startedFromStartpos: true,
        plyCount: moveHistory.length,
      };
    }
  }

  const single = new Chess(fen);
  posCounts.set(epdKey(fen), 1);
  return {
    snapshots: [{ squares: boardToSquares(single), repetitions: 0 }],
    posCounts,
    startedFromStartpos: fen.startsWith(
      "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -"
    ),
    plyCount: moveHistory?.length ?? (single.moveNumber() - 1) * 2 + (single.turn() === "b" ? 1 : 0),
  };
}

export async function selectMartianHersheyMove(
  assets: MartianHersheyAssets,
  fen: string,
  moveHistory?: readonly string[]
): Promise<MartianHersheyMoveResult> {
  const chess = new Chess(fen);
  const legalMoves = chess.moves({ verbose: true });
  if (legalMoves.length === 0) {
    throw new Error("No legal moves available for Martian Hershey");
  }
  if (legalMoves.length === 1) {
    const only = legalMoves[0];
    return { uci: moveToUci(only), san: only.san, value: 0 };
  }

  const { snapshots, posCounts, startedFromStartpos, plyCount } = buildHistory(
    fen,
    moveHistory
  );

  // 1. Polyglot opening book lookup (first 24 plies / 12 moves per side)
  if (assets.book && plyCount < MAX_BOOK_PLIES) {
    const bookMove = lookupPolyglotBookMove(assets.book, chess);
    if (bookMove) {
      return {
        uci: moveToUci(bookMove),
        san: bookMove.san,
        value: 0,
      };
    }
  }

  // 2. 30-node PUCT MCTS on martian-hershey.onnx
  const fillEmptyHistory = !startedFromStartpos && snapshots.length === 1;
  const rootSnap = snapshots[snapshots.length - 1];
  const root = createNode(fen, null, 1.0, new MiniBoard(fen), rootSnap.repetitions);

  for (let sim = 0; sim < MARTIAN_MCTS_NODES; sim++) {
    const path: MctsNode[] = [root];
    const pathSnaps: Lc0BoardSnapshot[] = [...snapshots];
    let cur = root;

    while (cur.expanded && cur.terminalValue === null && cur.children.length > 0) {
      cur = selectPuctChild(cur);
      path.push(cur);
      pathSnaps.push(cur.boardSnapshot);
    }

    let leafValue: number;
    if (cur.terminalValue !== null) {
      leafValue = cur.terminalValue;
    } else {
      const nodeBoard = new Chess(cur.fen);
      if (nodeBoard.isCheckmate()) {
        cur.terminalValue = -1.0;
        cur.expanded = true;
        leafValue = -1.0;
      } else if (nodeBoard.isDraw() || cur.boardSnapshot.repetitions >= 2) {
        cur.terminalValue = 0.0;
        cur.expanded = true;
        leafValue = 0.0;
      } else {
        const nodeMoves = nodeBoard.moves({ verbose: true });
        if (nodeMoves.length === 0) {
          cur.terminalValue = 0.0;
          cur.expanded = true;
          leafValue = 0.0;
        } else {
          const planes = encodeLc0Planes(
            pathSnaps.slice(-8),
            cur.turn,
            cur.castling,
            cur.halfmove,
            fillEmptyHistory && path.length === 1
          );
          const { priors, value } = await evaluateNet(
            assets.session,
            planes,
            nodeMoves,
            cur.turn === "b"
          );
          leafValue = value;
          cur.expanded = true;

          for (const m of nodeMoves) {
            const uci = moveToUci(m);
            nodeBoard.move(m);
            const childFen = nodeBoard.fen();
            nodeBoard.undo();

            const priorCount = posCounts.get(epdKey(childFen)) ?? 0;
            cur.children.push(
              createNode(childFen, uci, priors.get(uci) ?? 0, new MiniBoard(childFen), priorCount)
            );
          }
        }
      }
    }

    let v = leafValue;
    for (let i = path.length - 1; i >= 0; i--) {
      path[i].visits += 1;
      path[i].valueSum += v;
      v = -v;
    }
  }

  // Pick most-visited child (tie-break by policy prior)
  if (root.children.length === 0) {
    const fallback = legalMoves[0];
    return { uci: moveToUci(fallback), san: fallback.san, value: 0 };
  }

  let best = root.children[0];
  for (let i = 1; i < root.children.length; i++) {
    const c = root.children[i];
    if (
      c.visits > best.visits ||
      (c.visits === best.visits && c.prior > best.prior)
    ) {
      best = c;
    }
  }

  const chosen =
    legalMoves.find((m) => moveToUci(m) === best.uciFromParent) ?? legalMoves[0];
  const rootValue = root.visits > 0 ? root.valueSum / root.visits : 0;
  return {
    uci: moveToUci(chosen),
    san: chosen.san,
    value: rootValue,
    clear: isClearChoice(root.children.map((c) => c.visits), best.visits),
  };
}

// ----- Santa Hershey (Maia 1200, one-node policy) -----

export async function selectSantaMove(
  session: ort.InferenceSession,
  fen: string,
  moveHistory: readonly string[] | undefined,
  temperature: number
): Promise<MartianHersheyMoveResult> {
  const chess = new Chess(fen);
  const legalMoves = chess.moves({ verbose: true });
  const { snapshots, startedFromStartpos } = buildHistory(fen, moveHistory);
  const parts = fen.split(" ");

  const planes = encodeLc0Planes(
    snapshots,
    chess.turn(),
    parts[2] ?? "-",
    Number(parts[4] ?? 0),
    !startedFromStartpos && snapshots.length === 1
  );
  const { priors, value } = await evaluateNet(session, planes, legalMoves, chess.turn() === "b");

  const weights = legalMoves.map((m) =>
    Math.pow(priors.get(moveToUci(m)) ?? 0, 1 / Math.max(0.05, temperature))
  );
  let roll = Math.random() * weights.reduce((a, b) => a + b, 0);
  let index = weights.findIndex((w) => (roll -= w) <= 0);
  if (index < 0) index = 0;

  const move = legalMoves[index];
  return {
    uci: moveToUci(move),
    san: move.san,
    value,
    clear: isClearChoice(weights, weights[index]),
  };
}
