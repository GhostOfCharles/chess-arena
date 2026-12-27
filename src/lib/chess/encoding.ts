import { Chess, Color, Move, PieceSymbol, Square } from "chess.js";

export const NUM_PLANES = 18;
export const BOARD_SQUARES = 64;
export const POLICY_SIZE = 4096;

const PIECE_TO_CODE: Record<Color, Record<PieceSymbol, number>> = {
  w: { p: 1, n: 2, b: 3, r: 4, q: 5, k: 6 },
  b: { p: 7, n: 8, b: 9, r: 10, q: 11, k: 12 },
};

// Swaps White (1..6) <-> Black (7..12) while keeping 0 (empty) unchanged.
const PIECE_SWAP_LUT = [0, 7, 8, 9, 10, 11, 12, 1, 2, 3, 4, 5, 6] as const;

const FILES = ["a", "b", "c", "d", "e", "f", "g", "h"] as const;
const RANKS = ["1", "2", "3", "4", "5", "6", "7", "8"] as const;

/**
 * Convert algebraic square ('a1'..'h8') to python-chess 0..63 index (a1=0, h8=63).
 */
export function squareToIndex(sq: Square): number {
  const file = sq.charCodeAt(0) - 97; // 'a' -> 0 .. 'h' -> 7
  const rank = sq.charCodeAt(1) - 49; // '1' -> 0 .. '8' -> 7
  return rank * 8 + file;
}

/**
 * Convert python-chess 0..63 index back to algebraic Square ('a1'..'h8').
 */
export function indexToSquare(idx: number): Square {
  const file = idx & 7;
  const rank = idx >> 3;
  return `${FILES[file]}${RANKS[rank]}` as Square;
}

/**
 * Chebyshev distance between two 0..63 squares (matches python-chess chess.square_distance).
 */
export function squareDistance(sqA: number, sqB: number): number {
  const df = Math.abs((sqA & 7) - (sqB & 7));
  const dr = Math.abs((sqA >> 3) - (sqB >> 3));
  return Math.max(df, dr);
}

/**
 * Encode a move's (from, to) into canonical 0..4095 policy index, flipping vertically for Black.
 */
export function encodeMoveIndex(from: Square, to: Square, flip: boolean): number {
  const rawFrom = squareToIndex(from);
  const rawTo = squareToIndex(to);
  const f = flip ? rawFrom ^ 56 : rawFrom;
  const t = flip ? rawTo ^ 56 : rawTo;
  return f * 64 + t;
}

/**
 * Exact TypeScript port of `encode_board_state` + `expand_boards_to_planes` from
 * `chess-bot/preprocess.py` and `chess-bot/model.py`.
 * Returns a Float32Array of length 18 * 8 * 8 = 1152 in NCHW layout (1, 18, 8, 8).
 */
export function encodeBoardToPlanes(chess: Chess): Float32Array {
  const planes = new Float32Array(NUM_PLANES * BOARD_SQUARES);
  const turn = chess.turn();
  const isBlack = turn === "b";

  // 1. Compact board (64 codes) + canonical flip/color swap
  for (let sq = 0; sq < BOARD_SQUARES; sq++) {
    const piece = chess.get(indexToSquare(sq));
    if (!piece) continue;
    const rawCode = PIECE_TO_CODE[piece.color][piece.type];
    const canonCode = isBlack ? PIECE_SWAP_LUT[rawCode] : rawCode;
    const canonSq = isBlack ? sq ^ 56 : sq;
    // canonCode is 1..12 -> planes 0..11
    planes[(canonCode - 1) * BOARD_SQUARES + canonSq] = 1.0;
  }

  // 2. Plane 12: original side-to-move (1.0 = White, 0.0 = Black)
  const turnVal = isBlack ? 0.0 : 1.0;
  const turnOffset = 12 * BOARD_SQUARES;
  for (let sq = 0; sq < BOARD_SQUARES; sq++) {
    planes[turnOffset + sq] = turnVal;
  }

  // 3. Planes 13..16: canonical castling rights (self K, self Q, opp K, opp Q)
  const fenParts = chess.fen({ forceEnpassantSquare: true }).split(" ");
  const castlingStr = fenParts[2] ?? "-";
  let rawCastling = 0;
  if (castlingStr.includes("K")) rawCastling |= 1;
  if (castlingStr.includes("Q")) rawCastling |= 2;
  if (castlingStr.includes("k")) rawCastling |= 4;
  if (castlingStr.includes("q")) rawCastling |= 8;

  const canonCastling = isBlack
    ? ((rawCastling & 0x3) << 2) | ((rawCastling & 0xc) >> 2)
    : rawCastling;

  for (let bit = 0; bit < 4; bit++) {
    if (((canonCastling >> bit) & 1) === 1) {
      const offset = (13 + bit) * BOARD_SQUARES;
      for (let sq = 0; sq < BOARD_SQUARES; sq++) {
        planes[offset + sq] = 1.0;
      }
    }
  }

  // 4. Plane 17: en passant target file on canonical 6th rank (rank 5 => squares 40..47)
  const epStr = fenParts[3] ?? "-";
  if (epStr !== "-") {
    const epFile = epStr.charCodeAt(0) - 96; // 1..8
    if (epFile >= 1 && epFile <= 8) {
      const epSq = 5 * 8 + (epFile - 1);
      planes[17 * BOARD_SQUARES + epSq] = 1.0;
    }
  }

  return planes;
}

export interface LegalMoveMaskResult {
  mask: Uint8Array;
  idxToMove: Map<number, Move>;
}

/**
 * Exact TypeScript port of `build_legal_move_mask` from `chess-bot/model.py`.
 */
export function buildLegalMoveMask(chess: Chess): LegalMoveMaskResult {
  const flip = chess.turn() === "b";
  const mask = new Uint8Array(POLICY_SIZE);
  const idxToMove = new Map<number, Move>();

  const legalMoves = chess.moves({ verbose: true });
  for (const move of legalMoves) {
    const idx = encodeMoveIndex(move.from, move.to, flip);
    if (move.promotion && move.promotion !== "q" && idxToMove.has(idx)) {
      continue;
    }
    mask[idx] = 1;
    idxToMove.set(idx, move);
  }

  return { mask, idxToMove };
}

/**
 * Exact TypeScript port of `apply_aggression_bonus` from `chess-bot/play.py`:
 *   +0.5 for Queen/Rook move
 *   +0.3 for capture
 *   +0.6 for check
 *   +0.4 for destination within Chebyshev distance <= 2 of enemy king
 * Multiplied by `aggression` (0.3) and added to legal move logits.
 */
export function applyAggressionBonus(
  logits: Float32Array,
  chess: Chess,
  idxToMove: Map<number, Move>,
  aggression: number
): Float32Array {
  const adjusted = new Float32Array(logits);
  if (aggression <= 0.0) {
    return adjusted;
  }

  const oppColor: Color = chess.turn() === "w" ? "b" : "w";
  const enemyKingSquares = chess.findPiece({ type: "k", color: oppColor });
  const enemyKingSq =
    enemyKingSquares.length > 0 ? squareToIndex(enemyKingSquares[0]) : null;

  for (const [idx, move] of idxToMove.entries()) {
    let bonus = 0.0;
    if (move.piece === "q" || move.piece === "r") {
      bonus += 0.5;
    }
    if (move.isCapture() || move.isEnPassant()) {
      bonus += 0.3;
    }
    if (move.san.includes("+") || move.san.includes("#")) {
      bonus += 0.6;
    }
    if (
      enemyKingSq !== null &&
      squareDistance(squareToIndex(move.to), enemyKingSq) <= 2
    ) {
      bonus += 0.4;
    }
    if (bonus > 0.0) {
      adjusted[idx] += bonus * aggression;
    }
  }

  return adjusted;
}

/**
 * Exact TypeScript port of `sample_move` from `chess-bot/model.py`.
 * Masks illegal moves to -Infinity and samples with temperature (or argmax if <= 1e-4).
 */
export function sampleMove(
  logits: Float32Array,
  legalMask: Uint8Array,
  temperature: number,
  rng: () => number = Math.random
): { chosenIdx: number; topIndices: number[] } {
  const legalIndices: number[] = [];
  for (let i = 0; i < POLICY_SIZE; i++) {
    if (legalMask[i] === 1) {
      legalIndices.push(i);
    }
  }

  if (legalIndices.length === 0) {
    throw new Error("No legal moves available on board.");
  }

  // Sort legal indices descending by raw logit for deterministic tie-free top-K inspection
  const sortedByLogit = [...legalIndices].sort((a, b) => logits[b] - logits[a]);

  if (temperature <= 1e-4) {
    return {
      chosenIdx: sortedByLogit[0],
      topIndices: sortedByLogit.slice(0, 5),
    };
  }

  let maxScaled = -Infinity;
  const scaled = new Float64Array(legalIndices.length);
  for (let k = 0; k < legalIndices.length; k++) {
    const val = logits[legalIndices[k]] / temperature;
    scaled[k] = val;
    if (val > maxScaled) maxScaled = val;
  }

  let sumExp = 0.0;
  const probs = new Float64Array(legalIndices.length);
  for (let k = 0; k < legalIndices.length; k++) {
    const e = Math.exp(scaled[k] - maxScaled);
    probs[k] = e;
    sumExp += e;
  }

  let r = rng() * sumExp;
  let chosenIdx = legalIndices[legalIndices.length - 1];
  for (let k = 0; k < legalIndices.length; k++) {
    r -= probs[k];
    if (r <= 0) {
      chosenIdx = legalIndices[k];
      break;
    }
  }

  return {
    chosenIdx,
    topIndices: sortedByLogit.slice(0, 5),
  };
}

/** Lead in share the chosen move needs over every other move to count as obvious. */
const CLEAR_CHOICE_MARGIN = 0.6;

/** True when the chosen move's weight (policy or visits) dwarfs all the others. */
export function isClearChoice(weights: number[], chosen: number): boolean {
  const total = weights.reduce((a, b) => a + b, 0);
  const others = [...weights];
  others.splice(others.indexOf(chosen), 1);
  return total > 0 && (chosen - Math.max(0, ...others)) / total >= CLEAR_CHOICE_MARGIN;
}
