import { Chess, type Color, type PieceSymbol, type Square } from "chess.js";

export interface SantaGift {
  /** Square of the piece Santa takes away. */
  square: Square;
  piece: PieceSymbol;
  /** Position once the piece is gone. */
  fen: string;
}

/** Santa moves until the next gift: 8 to 10. */
export const nextGiftInterval = () => 8 + Math.floor(Math.random() * 3);

/**
 * Picks the opposing piece that has pushed furthest towards Santa's back rank
 * (ties are random). `fen` is the position right after Santa's move.
 * Skips pieces whose removal would be illegal, add a check, or leave the
 * player with no legal move.
 */
export function pickSantaGift(fen: string, santaColor: Color): SantaGift | null {
  const board = new Chess(fen);
  const victim: Color = santaColor === "w" ? "b" : "w";
  const kingOf = (b: Chess, color: Color) => b.findPiece({ type: "k", color })[0];
  const checkers = (b: Chess) => b.attackers(kingOf(b, victim), santaColor).length;
  const depth = (sq: Square) => (santaColor === "b" ? Number(sq[1]) : 9 - Number(sq[1]));

  const candidates = board
    .board()
    .flat()
    .flatMap((p) =>
      p && p.color === victim && p.type !== "k" ? [{ ...p, tie: Math.random() }] : []
    )
    .sort((a, b) => depth(b.square) - depth(a.square) || a.tie - b.tie);

  for (const { square, type } of candidates) {
    const next = new Chess(fen);
    next.remove(square);
    const exposesSanta = next.isAttacked(kingOf(next, santaColor), victim);
    if (exposesSanta || checkers(next) > checkers(board) || next.moves().length === 0) {
      continue;
    }
    return { square, piece: type, fen: next.fen({ forceEnpassantSquare: true }) };
  }
  return null;
}
