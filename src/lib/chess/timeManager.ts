import { Chess, type Color, type Move, type PieceSymbol, type Square } from "chess.js";

export interface EngineSuggestion {
  move: Move;
  /** Engine eval in pawns from the bot's point of view. */
  evalPawns: number;
  /** Square the opponent just moved to, and whether that move was a capture. */
  lastOpponentTo?: Square | null;
  lastOpponentWasCapture?: boolean;
  /** The engine found one move far better than the rest. */
  clearBest?: boolean;
}

export interface TimingPlan {
  thinkSec: number;
  label: string;
}

type Piece = { square: Square; type: PieceSymbol; color: Color };

const BASE_SEC = 600; // 10+0
const VALUES: Record<PieceSymbol, number> = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 100 };

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const uniform = (lo: number, hi: number) => lo + Math.random() * (hi - lo);

/** Right-skewed random duration around `median`, kept within [lo, hi]. */
function sample(median: number, sigma: number, lo: number, hi: number): number {
  const u1 = Math.max(1e-7, Math.random());
  const gauss = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * Math.random());
  return clamp(Math.exp(Math.log(Math.max(0.05, median)) + sigma * gauss), lo, hi);
}

const isCapture = (m: Move) => m.isCapture() || m.isEnPassant();

function pieces(board: Chess): Piece[] {
  return board.board().flat().filter((p): p is Piece => p !== null);
}

/** Position after `move`, leaving the original board untouched. */
function after(board: Chess, move: Move): Chess {
  const next = new Chess(board.fen());
  next.move({ from: move.from, to: move.to, promotion: move.promotion });
  return next;
}

/** How much checking a recapture needs: 0 = automatic, higher = slower. */
function recaptureTension(board: Chess, move: Move, legal: Move[]): number {
  const captures = legal.filter(isCapture);
  const choices = captures.filter((m) => m.to === move.to).length;
  const next = after(board, move);
  const opponent: Color = board.turn() === "w" ? "b" : "w";
  const mine = VALUES[move.piece];
  let score = 0;

  if (choices >= 3) score += 3;
  else if (choices === 2) score += 1;
  if (captures.length >= 2 && choices <= 1) score += 2;
  if (captures.length >= 3) score += 1;
  if (board.inCheck()) score += 1;
  if (next.inCheck()) score += 2;

  const attackers = next.attackers(move.to, opponent);
  if (attackers.length > 0) {
    const cheapest = Math.min(...attackers.map((s) => VALUES[next.get(s)!.type]));
    score += cheapest < mine ? 2 : 1;
  }

  if (move.captured && VALUES[move.captured] > mine) score += 1;
  if (legal.some((m) => m.san !== move.san && /[+#]/.test(m.san))) score += 1;
  if (pieces(board).some((p) => p.type === "q")) score += 1;
  if ("1278".includes(move.to[1])) score += 1;

  return score;
}

/** Value of the piece won if this capture is obviously free, else 0. */
function freePieceValue(board: Chess, move: Move): number {
  if (!move.isCapture() || !move.captured) return 0;
  const won = VALUES[move.captured];
  if (won < 3) return 0;

  const mine = VALUES[move.piece];
  const opponent: Color = board.turn() === "w" ? "b" : "w";
  const defended = after(board, move).isAttacked(move.to, opponent);

  if (mine >= 5 && defended && won <= mine) return 0;
  return won - mine >= 2 || !defended ? won : 0;
}

function isPassedPawn(pawn: Piece, all: Piece[]): boolean {
  const file = pawn.square.charCodeAt(0);
  const rank = Number(pawn.square[1]);
  const dir = pawn.color === "w" ? 1 : -1;
  return !all.some(
    (p) =>
      p.type === "p" &&
      p.color !== pawn.color &&
      Math.abs(p.square.charCodeAt(0) - file) <= 1 &&
      (Number(p.square[1]) - rank) * dir > 0
  );
}

function kingDistance(all: Piece[]): number {
  const [a, b] = all.filter((p) => p.type === "k").map((p) => p.square);
  return Math.max(
    Math.abs(a.charCodeAt(0) - b.charCodeAt(0)),
    Math.abs(Number(a[1]) - Number(b[1]))
  );
}

/** Passed-pawn facts shared by the endgame calculations. */
function passedInfo(all: Piece[]) {
  const passed = all.filter((p) => p.type === "p" && isPassedPawn(p, all));
  const advanced = (color: Color) =>
    passed.some(
      (p) => p.color === color && (color === "w" ? Number(p.square[1]) >= 5 : Number(p.square[1]) <= 4)
    );
  return { count: passed.length, race: advanced("w") && advanced("b") };
}

/** Situational multiplier on endgame think time (higher = more calculation). */
function endgameFactor(all: Piece[]): number {
  const has = (...types: PieceSymbol[]) => all.some((p) => types.includes(p.type));
  const n = all.filter((p) => p.type !== "k").length;
  let factor = n >= 11 ? 0.9 : n >= 7 ? 0.78 : n >= 4 ? 0.68 : 0.6;

  if (has("r") && !has("q", "n", "b")) factor *= 1.3;
  else if (has("r") && has("q")) factor *= 1.15;
  else if (has("q") && !has("r")) factor *= 1.2;

  if (has("p") && !has("n", "b", "r", "q")) factor = Math.max(factor, 0.85);

  const { count, race } = passedInfo(all);
  factor *= 1 + 0.12 * Math.min(2, count);
  if (race) factor *= 1.3;
  if (kingDistance(all) <= 3) factor *= 1.15;

  return clamp(factor, 0.45, 1.3);
}

function isCriticalEndgame(all: Piece[], evalPawns: number): boolean {
  const { count, race } = passedInfo(all);
  return Math.abs(evalPawns) <= 0.8 || count >= 2 || race || kingDistance(all) <= 2;
}

/** Match the opponent's long thinks in critical spots, speed up in clear ones. */
function opponentPace(oppThinkSec: number, critical: boolean): number {
  if (oppThinkSec >= 60) return critical ? 1.05 : 0.78;
  if (oppThinkSec >= 20) return critical ? 1 : 0.88;
  return 1;
}

/**
 * Decides how long the bot "thinks" in a 10+0 game, based on the position,
 * both clocks and the opponent's pace.
 */
export class HumanTimeManager {
  public remainingSec = BASE_SEC;
  private gamePace = uniform(0.92, 1.12);
  private flow = 1;

  public reset(): void {
    this.remainingSec = BASE_SEC;
    this.gamePace = uniform(0.92, 1.12);
    this.flow = 1;
  }

  public sync(observedSec: number): void {
    this.remainingSec = clamp(observedSec, 0, BASE_SEC + 60);
  }

  private updateFlow(think: number, refMed: number, pressure: number): void {
    const ratio = think / Math.max(0.4, pressure) / Math.max(1, refMed);
    const upper = this.remainingSec >= 120 ? 1.22 : 1;
    this.flow = clamp(0.7 * this.flow + 0.3 * ratio, 0.84, upper);
  }

  /** Below 1 means hurry up, above 1 means there is time to spare. */
  private clockPressure(moveNumber: number, oppRemainingSec: number): number {
    const rem = this.remainingSec;
    let pressure: number;

    if (rem < 120) {
      pressure = 0.35 + 0.3 * Math.max(0, (rem - 45) / 75);
    } else if (rem < 240) {
      pressure = 0.65 + 0.35 * ((rem - 120) / 120);
    } else {
      const expected = Math.max(60, BASE_SEC - (moveNumber - 1) * 10);
      const surplus = Math.max(0, rem - expected);
      pressure =
        moveNumber >= 10
          ? 1 + Math.min(0.28, surplus / 450)
          : 1 + Math.min(0.15, surplus / 600);
    }

    // Ease off the pace gap: speed up when far ahead or behind on the clock.
    if (oppRemainingSec > 0) {
      const diff = rem - oppRemainingSec;
      if (diff >= 90 && rem >= 150) {
        pressure *= Math.max(0.76, 1 - 0.22 * Math.min(1, diff / 300));
      } else if (diff < 0) {
        pressure *= Math.max(0.75, 1 - 0.22 * Math.min(1, -diff / 300));
      }
    }

    return clamp(pressure, 0.25, 1.3);
  }

  public sampleDecision(
    board: Chess,
    { move, evalPawns, lastOpponentTo, lastOpponentWasCapture, clearBest }: EngineSuggestion,
    oppThinkSec = 0,
    oppRemainingSec = BASE_SEC
  ): TimingPlan {
    const plan = (thinkSec: number, label: string): TimingPlan => ({ thinkSec, label });

    const rem = this.remainingSec;
    const legal = board.moves({ verbose: true });
    const all = pieces(board);
    const fullmove = board.moveNumber();
    const pressure = this.clockPressure(fullmove, oppRemainingSec);
    const hurry = Math.min(1, pressure);
    const captureCount = legal.filter(isCapture).length;

    // Time scramble: always fast.
    if (rem < 45) {
      const think = sample(0.5, 0.35, 0.2, 1.15);
      return plan(Math.min(think, Math.max(0.18, rem * 0.08)), "scramble");
    }

    // Opponent nearly out of time: stay brisk.
    if (oppRemainingSec < 12) return plan(sample(0.72, 0.32, 0.32, 1.45), "opponent_low");

    // Rare freeze in a sharp position on a low clock.
    if (rem < 120 && (board.inCheck() || captureCount >= 2) && Math.random() < 0.04) {
      return plan(Math.min(sample(4.5, 0.35, 2.2, 8.5), rem * 0.14), "panic_freeze");
    }

    // Bare king.
    if (!all.some((p) => p.color === board.turn() && p.type !== "k")) {
      return rem >= 120
        ? plan(sample(0.95, 0.28, 0.55, 1.55) * Math.min(1.02, pressure), "bare_king")
        : plan(sample(0.72, 0.28, 0.42, 1.15) * hurry, "bare_king");
    }

    // Simple mating net: queen/rook against a bare king.
    const opponentBare = !all.some((p) => p.color !== board.turn() && p.type !== "k");
    const ours = all.filter((p) => p.color === board.turn() && p.type !== "k");
    if (opponentBare && ours.length <= 3 && ours.some((p) => p.type === "q" || p.type === "r")) {
      return plan(sample(1.05, 0.28, 0.55, 1.85) * hurry, "simple_mate");
    }

    // Forced or nearly forced, then mate in one.
    if (legal.length === 1) return plan(sample(0.92, 0.26, 0.6, 1.4) * hurry, "forced");
    if (move.san.endsWith("#")) return plan(sample(1.05, 0.36, 0.55, 1.8) * hurry, "mate");
    if (legal.length <= 3) return plan(sample(1.22, 0.28, 0.8, 1.9) * hurry, "forced");

    // Recaptures: the more there is to check, the longer it takes.
    if (lastOpponentWasCapture && isCapture(move) && move.to === lastOpponentTo) {
      const tension = recaptureTension(board, move, legal);

      if (tension === 0 && Math.random() < 0.4) {
        return plan(sample(0.45, 0.22, 0.18, 0.85), "recapture_instant");
      }

      const [med, sigma, lo, hi] =
        tension === 0 ? [0.95, 0.28, 0.5, 1.7]
        : tension <= 2 ? [1.65, 0.32, 0.85, 3.1]
        : tension <= 4 ? [3.2, 0.38, 1.55, 7.2]
        : [5.8, 0.42, 2.8, 13];

      let think =
        sample(med * opponentPace(oppThinkSec, tension >= 3), sigma, lo, hi) *
        Math.min(1.06, pressure);
      // Occasional second-guessing on an easy recapture.
      if (tension <= 2 && Math.random() < 0.06) think *= uniform(2, 3.6);
      return plan(think, "recapture");
    }

    // Obvious hanging piece.
    const free = freePieceValue(board, move);
    if (free >= 3) {
      return plan(sample(free >= 5 ? 0.85 : 1.05, 0.25, 0.55, 1.65) * hurry, "free_piece");
    }

    // Opening.
    if (fullmove <= 8) {
      const med = (2.85 + 0.25 * Math.min(fullmove, 6)) * opponentPace(oppThinkSec, true);
      return plan(sample(med, 0.38, 1.45, 7.5) * pressure, "opening");
    }

    const winning = evalPawns >= 4;
    // The arena's eval tops out near ±5.8, so "lost" has to start below that.
    const losing = evalPawns <= -5;
    const nonPawn = all.filter((p) => p.type !== "p" && p.type !== "k").length;
    const queens = all.filter((p) => p.type === "q").length;
    const trueEndgame = queens === 0 && (nonPawn <= 4 || (fullmove >= 34 && nonPawn <= 5));

    // King and pawn endings.
    if (nonPawn === 0) {
      const f = endgameFactor(all);
      if (winning || losing || clearBest) {
        const think = sample(Math.max(0.85, 1.6 * f), 0.32, 0.65, Math.max(2.4, 3.4 * f));
        return plan(think * Math.min(1.04, pressure), "pawn_eg_clear");
      }
      if (rem >= 150 && isCriticalEndgame(all, evalPawns) && Math.random() < 0.35) {
        const phase = 0.45;
        const complexity = this.complexity(board, legal, phase, evalPawns);
        const med = (8 + 2.5 * complexity) * Math.max(0.85, f);
        const think = sample(med, 0.32, 4, 18) * Math.min(1.06, pressure);
        this.updateFlow(think, 2.65 * f, pressure);
        return plan(think, "pawn_eg_deep");
      }
      const think = sample(
        Math.max(1.15, 2.65 * f),
        0.36,
        Math.max(0.85, 1.15 * f),
        Math.max(3.2, 5.4 * f)
      );
      return plan(think * Math.min(1.06, pressure), "pawn_eg");
    }

    const phase = trueEndgame
      ? 0.45
      : fullmove >= 10 && fullmove <= 33 && (nonPawn >= 6 || queens > 0)
        ? 1
        : 0.65;
    const complexity = this.complexity(board, legal, phase, evalPawns);
    const flowMult = this.gamePace * this.flow;

    // Queenless endgames.
    if (trueEndgame) {
      const f = endgameFactor(all);
      if (winning) {
        const think = sample(Math.max(0.9, 2.1 * f), 0.32, 0.65, Math.max(2.2, 4 * f));
        return plan(think * hurry, "endgame_win");
      }
      if (losing) {
        const think = sample(Math.max(0.85, 1.9 * f), 0.32, 0.65, Math.max(2.1, 3.6 * f));
        return plan(think * hurry, "losing");
      }

      if (clearBest) {
        const think = sample(Math.max(0.85, 1.8 * f), 0.32, 0.65, Math.max(2, 3.3 * f));
        return plan(think * hurry, "clear");
      }

      const rooksOnly = all.every((p) => "kpr".includes(p.type)) && nonPawn >= 1 && nonPawn <= 2;
      const pawns = all.filter((p) => p.type === "p").length;
      const critical = isCriticalEndgame(all, evalPawns);

      const refMed = rooksOnly
        ? (1.65 + 0.8 * complexity) * f
        : (3.4 + 1.85 * complexity) * f;
      let med = refMed * (rooksOnly ? clamp(flowMult, 0.88, 1.06) : clamp(flowMult, 0.9, 1.1));
      const lo = rooksOnly ? Math.max(0.55, 0.7 * f + 0.22) : Math.max(0.65, 1.35 * f);
      const hi = rooksOnly ? Math.max(2.4, 7.2 * f) : Math.max(3, 11 * f);

      let deepProb = rooksOnly
        ? pawns >= 4 && oppRemainingSec >= 60 ? 0.1 : 0
        : (board.inCheck() ? 0.2 : 0.12) * Math.max(0.7, f / 0.8);
      if (critical && (!rooksOnly || pawns >= 4)) deepProb = Math.min(0.6, deepProb * 1.6);
      med *= opponentPace(oppThinkSec, critical);

      if (rem >= 150 && Math.random() < deepProb) {
        const think =
          sample(
            Math.max(4.5, (13 + 2.8 * complexity) * f),
            0.3,
            Math.max(3.5, 9 * f),
            Math.max(8, 20 * f)
          ) * Math.min(1.08, pressure);
        this.updateFlow(think, refMed, pressure);
        return plan(think, "endgame_deep");
      }

      const think = sample(med, 0.38, lo, hi) * pressure;
      this.updateFlow(think, refMed, pressure);
      return plan(think, "endgame");
    }

    // Middlegame, including queen endings.
    const refMed = 4.95 + 2.95 * complexity;
    const baseMed = refMed * flowMult * opponentPace(oppThinkSec, complexity >= 0.65);

    if (winning) return plan(sample(baseMed * 0.55, 0.4, 1.1, 5.2) * hurry, "winning");
    if (losing) return plan(sample(2.4, 0.38, 1.05, 4.8) * hurry, "losing");

    if (clearBest) return plan(sample(1.65, 0.35, 1, 2.9) * hurry, "clear");

    const deepProb = board.inCheck() ? 0.42 : 0.19 + 0.12 * complexity;
    const deep = rem >= 150 && Math.random() < deepProb;
    let think = deep
      ? sample(17 + 4.5 * complexity, 0.3, 12, 32) * Math.min(1.08, pressure)
      : sample(baseMed * pressure, 0.42, 2.1, 16.5);

    // Never spend too large a share of the clock on one move.
    let budget = Math.min(rem >= 180 ? 34 : 22, rem * 0.15);
    if (rem < 120) budget = Math.min(budget, 5.5);
    think = Math.min(think, budget);
    this.updateFlow(think, refMed, pressure);

    return plan(think, deep ? "deep" : "normal");
  }

  /** 0..1 score of how much there is to calculate. */
  private complexity(board: Chess, legal: Move[], phase: number, evalPawns: number): number {
    const captures = legal.filter(isCapture).length;
    const checks = legal.filter((m) => /[+#]/.test(m.san)).length;
    return clamp(
      0.35 * phase +
        0.25 * Math.min(1, legal.length / 38) +
        Math.min(0.35, captures * 0.05 + checks * 0.08) +
        (Math.abs(evalPawns) <= 1.8 ? 0.2 : 0) +
        (board.inCheck() ? 0.25 : 0),
      0,
      1
    );
  }
}

/**
 * Subtract ONNX worker inference latency from the sampled human think target.
 */
export function computeThinkWaitMs(
  plan: TimingPlan,
  engineElapsedMs: number
): number {
  return Math.max(80, plan.thinkSec * 1000 - Math.max(0, engineElapsedMs));
}
