import type { Chess, Move, Square } from "chess.js";

export type TimingSource =
  | "maia"
  | "book"
  | "guard"
  | "mate"
  | "forced"
  | "bare_king";

export interface EngineSuggestion {
  move: Move;
  san: string;
  scoreText: string;
  guarded?: boolean;
  source?: TimingSource;
  clarityCp?: number | null;
  lastOpponentTo?: Square | null;
}

export interface TimingPlan {
  thinkSec: number;
  speedScale: number;
  label: string;
  complexity: number;
  pressure: number;
}

/**
 * Samples right-skewed human move timings calibrated for 10+0 Rapid games.
 * Direct TypeScript port of the standalone HumanTimeManager module.
 */
export class HumanTimeManager {
  public readonly baseSeconds: number;
  public readonly incrementSeconds: number;
  public remainingSec: number;

  private gamePace: number;
  private flowFactor: number;

  constructor(baseSeconds = 600, incrementSeconds = 0) {
    this.baseSeconds = Math.max(30, baseSeconds);
    this.incrementSeconds = Math.max(0, incrementSeconds);
    this.remainingSec = this.baseSeconds;
    this.gamePace = this.uniform(0.92, 1.12);
    this.flowFactor = 1.0;
  }

  private uniform(lo: number, hi: number): number {
    return lo + Math.random() * (hi - lo);
  }

  private gaussian(): number {
    const u1 = Math.max(1e-7, Math.random());
    const u2 = Math.random();
    return Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
  }

  private lognormalClamped(
    median: number,
    sigma: number,
    lo: number,
    hi: number
  ): number {
    const mu = Math.log(Math.max(0.05, median));
    const val = Math.exp(mu + sigma * this.gaussian());
    return Math.max(lo, Math.min(hi, val));
  }

  public reset(fullmoveNumber = 1): void {
    this.gamePace = this.uniform(0.92, 1.12);
    this.flowFactor = 1.0;
    if (fullmoveNumber <= 1) {
      this.remainingSec = this.baseSeconds;
    } else {
      const estSpent = Math.max(0, fullmoveNumber - 1) * 10.0;
      this.remainingSec = Math.max(120.0, this.baseSeconds - estSpent);
    }
  }

  public sync(observedSec: number): number {
    this.remainingSec = Math.max(
      0.0,
      Math.min(this.baseSeconds + 60.0, observedSec)
    );
    return this.remainingSec;
  }

  public deduct(elapsedSec: number): number {
    this.remainingSec = Math.max(
      0.0,
      this.remainingSec - Math.max(0.0, elapsedSec) + this.incrementSeconds
    );
    return this.remainingSec;
  }

  private updateFlow(think: number, refMed: number): void {
    const ratio = think / Math.max(1.0, refMed);
    const updated = 0.7 * this.flowFactor + 0.3 * ratio;
    const upper = this.remainingSec >= 120.0 ? 1.22 : 1.0;
    this.flowFactor = Math.max(0.84, Math.min(upper, updated));
  }

  private static isRecapture(
    board: Chess,
    move: Move,
    lastOpponentTo?: Square | null
  ): boolean {
    if (!move.isCapture()) return false;
    if (lastOpponentTo) {
      return move.to === lastOpponentTo;
    }
    const hist = board.history({ verbose: true });
    if (hist.length === 0) return false;
    return hist[hist.length - 1].to === move.to;
  }

  private static recaptureChoices(board: Chess, toSq: Square): number {
    return board
      .moves({ verbose: true })
      .filter((m) => m.isCapture() && m.to === toSq).length;
  }

  private static parseSignedEval(
    scoreText: string
  ): { evalPawns: number | null; winMate: boolean; lossMate: boolean } {
    const s = (scoreText || "").trim();
    if (!s) return { evalPawns: null, winMate: false, lossMate: false };
    if (s.startsWith("-M")) {
      return { evalPawns: null, winMate: false, lossMate: true };
    }
    if (s.startsWith("M") || s.startsWith("+M")) {
      return { evalPawns: null, winMate: true, lossMate: false };
    }
    const parsed = Number(s);
    if (Number.isFinite(parsed)) {
      return { evalPawns: parsed, winMate: false, lossMate: false };
    }
    return { evalPawns: null, winMate: false, lossMate: false };
  }

  private static nonPawnAndQueens(board: Chess): {
    nonPawn: number;
    queens: number;
  } {
    let nonPawn = 0;
    let queens = 0;
    for (const row of board.board()) {
      for (const cell of row) {
        if (!cell) continue;
        if (cell.type !== "p" && cell.type !== "k") {
          nonPawn += 1;
          if (cell.type === "q") {
            queens += 1;
          }
        }
      }
    }
    return { nonPawn, queens };
  }

  private static isBareKing(board: Chess): boolean {
    const side = board.turn();
    for (const row of board.board()) {
      for (const cell of row) {
        if (cell && cell.color === side && cell.type !== "k") {
          return false;
        }
      }
    }
    return true;
  }

  private static isTrueEndgame(board: Chess): boolean {
    const { nonPawn, queens } = HumanTimeManager.nonPawnAndQueens(board);
    if (queens === 0 && nonPawn <= 4) return true;
    if (nonPawn <= 2) return true;
    return board.moveNumber() >= 34 && nonPawn <= 5;
  }

  private static positionComplexity(
    board: Chess,
    source: TimingSource,
    absEval: number | null
  ): number {
    const legalCount = board.moves().length;
    const { nonPawn, queens } = HumanTimeManager.nonPawnAndQueens(board);
    const fullmove = board.moveNumber();

    let phase =
      10 <= fullmove && fullmove <= 33 && (nonPawn >= 6 || queens > 0)
        ? 1.0
        : 0.65;
    if (HumanTimeManager.isTrueEndgame(board)) {
      phase = 0.45;
    }

    const mobility = Math.min(1.0, legalCount / 38.0);
    const tension = absEval !== null && absEval <= 1.8 ? 0.2 : 0.0;
    const inCheck = board.inCheck() ? 0.25 : 0.0;
    const guarded = source === "guard" ? 0.3 : 0.0;
    const raw = 0.4 * phase + 0.3 * mobility + tension + inCheck + guarded;
    return Math.max(0.0, Math.min(1.0, raw));
  }

  private clockPressure(fullmoveNumber: number): number {
    const rem = this.remainingSec;
    if (rem < 120.0) {
      return 0.35 + 0.3 * Math.max(0.0, (rem - 45.0) / 75.0);
    }
    if (rem < 240.0) {
      return 0.65 + 0.35 * ((rem - 120.0) / 120.0);
    }
    const expectedRem = Math.max(
      60.0,
      this.baseSeconds - Math.max(0, fullmoveNumber - 1) * 10.0
    );
    const surplus = Math.max(0.0, rem - expectedRem);
    if (fullmoveNumber >= 10) {
      return 1.0 + Math.min(0.28, surplus / 450.0);
    }
    return 1.0 + Math.min(0.15, surplus / 600.0);
  }

  public sampleDecision(
    board: Chess,
    suggestion: EngineSuggestion,
    oppThinkSec = 0.0
  ): TimingPlan {
    const move = suggestion.move;
    const source: TimingSource = suggestion.source ?? "maia";
    const fullmove = board.moveNumber();
    const legalCount = board.moves().length;
    const pressure = this.clockPressure(fullmove);

    const { evalPawns: signedEval, winMate, lossMate } =
      HumanTimeManager.parseSignedEval(suggestion.scoreText);
    const absEval = signedEval !== null ? Math.abs(signedEval) : null;
    const winningDecisive = winMate || (signedEval !== null && signedEval >= 4.0);
    const losingHopeless = lossMate || (signedEval !== null && signedEval <= -7.5);
    const oppLongThink = oppThinkSec >= 20.0;
    const clarityCp = suggestion.clarityCp ?? null;

    const complexity = HumanTimeManager.positionComplexity(
      board,
      source,
      absEval
    );
    const { nonPawn } = HumanTimeManager.nonPawnAndQueens(board);

    // Time scramble (< 45s remaining)
    if (this.remainingSec < 45.0) {
      let think = this.lognormalClamped(0.55, 0.4, 0.22, 1.35);
      think = Math.min(think, Math.max(0.2, this.remainingSec * 0.12));
      return {
        thinkSec: think,
        speedScale: 0.65,
        label: "scramble",
        complexity,
        pressure,
      };
    }

    // 0. Bare King
    if (HumanTimeManager.isBareKing(board)) {
      if (this.remainingSec >= 120.0) {
        const think =
          this.lognormalClamped(1.25, 0.28, 0.8, 1.95) * Math.min(1.05, pressure);
        return {
          thinkSec: think,
          speedScale: 0.8,
          label: "bare_king",
          complexity,
          pressure,
        };
      }
      const think =
        this.lognormalClamped(0.85, 0.28, 0.55, 1.35) * Math.min(1.0, pressure);
      return {
        thinkSec: think,
        speedScale: 0.72,
        label: "bare_king",
        complexity,
        pressure,
      };
    }

    // 1. Forced single move, near-forced (<=3 moves), or Mate
    if (legalCount <= 3 || source === "mate") {
      if (legalCount === 1 || source === "mate") {
        const think =
          this.lognormalClamped(0.98, 0.26, 0.68, 1.45) * Math.min(1.0, pressure);
        return {
          thinkSec: think,
          speedScale: 0.78,
          label: "forced",
          complexity,
          pressure,
        };
      }
      const think =
        this.lognormalClamped(1.28, 0.3, 0.85, 2.0) * Math.min(1.0, pressure);
      return {
        thinkSec: think,
        speedScale: 0.8,
        label: "forced",
        complexity,
        pressure,
      };
    }

    // 2. Obvious recapture on opponent's last destination square
    if (HumanTimeManager.isRecapture(board, move, suggestion.lastOpponentTo)) {
      const choices = HumanTimeManager.recaptureChoices(board, move.to);
      let med: number;
      let lo: number;
      let hi: number;
      let sp: number;
      if (choices >= 2) {
        med = 2.65 * (oppLongThink ? 0.84 : 1.0);
        lo = 1.45;
        hi = 7.2;
        sp = 0.92;
      } else {
        med = 1.75 * (oppLongThink ? 0.84 : 1.0);
        lo = 1.05;
        hi = 4.2;
        sp = 0.85;
      }
      const think =
        this.lognormalClamped(med, 0.36, lo, hi) * Math.min(1.05, pressure);
      return {
        thinkSec: think,
        speedScale: sp,
        label: "recapture",
        complexity,
        pressure,
      };
    }

    // 3. Opening book / early opening moves
    if (source === "book") {
      let med: number;
      let lo: number;
      let hi: number;
      if (fullmove <= 1) {
        med = 1.85;
        lo = 1.15;
        hi = 3.8;
      } else if (fullmove <= 3) {
        med = 1.55;
        lo = 1.0;
        hi = 3.3;
      } else {
        med = 1.9 + 0.42 * Math.min(fullmove - 3, 8);
        lo = 1.15;
        hi = 7.8;
      }
      if (oppLongThink && fullmove >= 2 && fullmove <= 8) {
        med *= 0.82;
      }
      const think =
        this.lognormalClamped(med, 0.4, lo, hi) * Math.min(1.08, pressure);
      return {
        thinkSec: think,
        speedScale: fullmove <= 1 ? 0.88 : 0.86,
        label: "book",
        complexity,
        pressure,
      };
    }

    // 4. Pure King + Pawn endgames
    if (nonPawn === 0) {
      if (
        winningDecisive ||
        losingHopeless ||
        (clarityCp !== null && clarityCp >= 120)
      ) {
        const think =
          this.lognormalClamped(1.35, 0.32, 0.85, 2.25) *
          Math.min(1.04, pressure);
        return {
          thinkSec: think,
          speedScale: 0.84,
          label: "pawn_eg",
          complexity,
          pressure,
        };
      }
      const think =
        this.lognormalClamped(2.45, 0.36, 1.45, 4.2) * Math.min(1.08, pressure);
      return {
        thinkSec: think,
        speedScale: 0.92,
        label: "pawn_eg",
        complexity,
        pressure,
      };
    }

    // 5. Middlegame vs Queen-aware Endgame
    const isEndgame = HumanTimeManager.isTrueEndgame(board);
    const flowMult = this.gamePace * this.flowFactor;

    if (isEndgame) {
      if (winningDecisive) {
        const think =
          this.lognormalClamped(1.85, 0.36, 0.95, 3.6) * Math.min(1.0, pressure);
        return {
          thinkSec: think,
          speedScale: 0.84,
          label: "endgame_win",
          complexity,
          pressure,
        };
      }
      if (losingHopeless) {
        const think =
          this.lognormalClamped(1.65, 0.36, 0.9, 3.1) * Math.min(1.0, pressure);
        return {
          thinkSec: think,
          speedScale: 0.84,
          label: "losing",
          complexity,
          pressure,
        };
      }
      if (clarityCp !== null && clarityCp >= 180) {
        const think =
          this.lognormalClamped(1.55, 0.34, 0.9, 2.7) * Math.min(1.0, pressure);
        return {
          thinkSec: think,
          speedScale: 0.8,
          label: "clear",
          complexity,
          pressure,
        };
      }

      const refMed = 3.2 + 1.85 * complexity;
      const med = refMed * Math.max(0.9, Math.min(1.12, flowMult));
      const deepProb =
        board.inCheck() || source === "guard" ? 0.22 : 0.13;

      if (
        this.remainingSec >= 150.0 &&
        nonPawn >= 2 &&
        legalCount >= 6 &&
        Math.random() < deepProb
      ) {
        const deepEgMed = 14.5 + 3.0 * complexity;
        const think =
          this.lognormalClamped(deepEgMed, 0.3, 10.0, 22.0) *
          Math.min(1.1, pressure);
        this.updateFlow(think, refMed);
        return {
          thinkSec: think,
          speedScale: 1.12,
          label: "deep",
          complexity,
          pressure,
        };
      }

      const think = this.lognormalClamped(med, 0.42, 1.35, 10.0) * pressure;
      this.updateFlow(think, refMed);
      return {
        thinkSec: think,
        speedScale: 0.92,
        label: "endgame",
        complexity,
        pressure,
      };
    }

    // Middlegame
    const refMed = 4.35 + 2.75 * complexity;
    let baseMed = refMed * flowMult;

    if (winningDecisive) {
      baseMed *= 0.55;
      const think =
        this.lognormalClamped(baseMed, 0.4, 1.1, 5.2) * Math.min(1.0, pressure);
      return {
        thinkSec: think,
        speedScale: 0.85,
        label: "winning",
        complexity,
        pressure,
      };
    }

    if (losingHopeless) {
      const think =
        this.lognormalClamped(2.4, 0.38, 1.05, 4.8) * Math.min(1.0, pressure);
      return {
        thinkSec: think,
        speedScale: 0.85,
        label: "losing",
        complexity,
        pressure,
      };
    }

    if (clarityCp !== null && clarityCp >= 180) {
      const think =
        this.lognormalClamped(1.65, 0.35, 1.0, 2.9) * Math.min(1.0, pressure);
      return {
        thinkSec: think,
        speedScale: 0.82,
        label: "clear",
        complexity,
        pressure,
      };
    }

    const deepProb =
      source === "guard" || board.inCheck()
        ? 0.4
        : 0.15 + 0.1 * complexity;

    let think: number;
    let label: string;
    let speed: number;

    if (this.remainingSec >= 150.0 && Math.random() < deepProb) {
      const deepMed = 16.5 + 4.5 * complexity;
      think =
        this.lognormalClamped(deepMed, 0.3, 12.0, 32.0) *
        Math.min(1.08, pressure);
      label = "deep";
      speed = 1.22;
    } else {
      think = Math.min(
        15.5,
        this.lognormalClamped(baseMed * pressure, 0.44, 1.85, 15.5)
      );
      label = "normal";
      speed = pressure >= 0.8 ? 1.0 : 0.85;
    }

    const capLimit = this.remainingSec >= 180.0 ? 34.0 : 22.0;
    let maxBudget = Math.min(capLimit, Math.max(0.5, this.remainingSec * 0.15));
    if (this.remainingSec < 120.0) {
      maxBudget = Math.min(maxBudget, 5.5);
    }
    think = Math.min(think, maxBudget);
    this.updateFlow(think, refMed);

    return {
      thinkSec: think,
      speedScale: speed,
      label,
      complexity,
      pressure,
    };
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
