/**
 * Martian Hershey (2200) — browser-side ONNX engine backed by the fine-tuned
 * 6-block Maia-2200 SE-ResNet + Polyglot opening book (40,420 moves).
 *
 * Behavior:
 *  1. For up to 24 plies (12 moves per side), query martian-hershey-book.bin
 *     and sample weighted-randomly proportional to book weight.
 *  2. Out of book, run 30-node PUCT MCTS on martian-hershey.onnx and play the
 *     most-visited root move (matching Lc0 go nodes 30).
 */

import { Chess, type Move } from "chess.js";
import * as ort from "onnxruntime-web/wasm";
import {
  encodeLc0Planes,
  LC0_POLICY_SOFTMAX_TEMP,
  type Lc0BoardSnapshot,
  uciToLc0PolicyIndex,
} from "./lc0Encoding";
import { lookupPolyglotBookMove } from "./polyglot";

export interface MartianHersheyAssets {
  readonly session: ort.InferenceSession;
  readonly book: Uint8Array | null;
}

export interface MartianHersheyMoveResult {
  readonly uci: string;
  readonly san: string;
  readonly value: number;
}

const MAX_BOOK_PLIES = 24;
const MCTS_NODES = 30;
const CPUCT = 1.745;
const FPU_REDUCTION = 0.33;

function moveToUci(m: Move): string {
  return `${m.from}${m.to}${m.promotion ?? ""}`;
}

function isCastlingMove(m: Move): boolean {
  return m.isKingsideCastle() || m.isQueensideCastle();
}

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
      const moved = replay.move({
        from: uci.slice(0, 2),
        to: uci.slice(2, 4),
        promotion: uci.length > 4 ? uci[4] : undefined,
      });
      if (!moved) {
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

interface MctsNode {
  fen: string;
  moveFromParent: Move | null;
  prior: number;
  visits: number;
  valueSum: number;
  expanded: boolean;
  terminalValue: number | null;
  children: MctsNode[];
  snapshot: Lc0BoardSnapshot;
  castling: string;
  halfmove: number;
  turn: "w" | "b";
}

function createNode(
  fen: string,
  moveFromParent: Move | null,
  prior: number,
  snapshot: Lc0BoardSnapshot
): MctsNode {
  const parts = fen.split(" ");
  return {
    fen,
    moveFromParent,
    prior,
    visits: 0,
    valueSum: 0,
    expanded: false,
    terminalValue: null,
    children: [],
    snapshot,
    castling: parts[2] ?? "-",
    halfmove: parts[4] ? Number(parts[4]) : 0,
    turn: parts[1] === "b" ? "b" : "w",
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

  let best = node.children[0];
  let bestScore = -Infinity;
  for (const child of node.children) {
    const q = child.visits > 0 ? -(child.valueSum / child.visits) : fpuValue;
    const u = (CPUCT * child.prior * sqrtParent) / (1 + child.visits);
    const score = q + u;
    if (score > bestScore) {
      bestScore = score;
      best = child;
    }
  }
  return best;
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
  const root = createNode(fen, null, 1.0, rootSnap);

  for (let sim = 0; sim < MCTS_NODES; sim++) {
    const path: MctsNode[] = [root];
    const pathSnaps: Lc0BoardSnapshot[] = [...snapshots];
    let cur = root;

    while (cur.expanded && cur.terminalValue === null && cur.children.length > 0) {
      cur = selectPuctChild(cur);
      path.push(cur);
      pathSnaps.push(cur.snapshot);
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
      } else if (nodeBoard.isDraw() || cur.snapshot.repetitions >= 2) {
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
            const childSquares = boardToSquares(nodeBoard);
            nodeBoard.undo();

            const priorCount = posCounts.get(epdKey(childFen)) ?? 0;
            cur.children.push(
              createNode(childFen, m, priors.get(uci) ?? 0, {
                squares: childSquares,
                repetitions: priorCount,
              })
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

  const chosen = best.moveFromParent ?? legalMoves[0];
  const rootValue = root.visits > 0 ? root.valueSum / root.visits : 0;
  return {
    uci: moveToUci(chosen),
    san: chosen.san,
    value: rootValue,
  };
}
