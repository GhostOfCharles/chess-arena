import { Chess, Color, Move, PieceSymbol, Square } from "chess.js";
import { indexToSquare, squareToIndex } from "./encoding";

export interface QueuedPremove {
  from: Square;
  to: Square;
  promotion?: PieceSymbol;
}

export interface VirtualSquarePiece {
  type: PieceSymbol;
  color: Color;
}

export type VirtualBoardMap = Map<Square, VirtualSquarePiece>;

export interface ConsumedPremoveResult {
  move: Move;
  nextFen: string;
  remainingQueue: QueuedPremove[];
}

const KNIGHT_DELTAS: ReadonlyArray<readonly [number, number]> = [
  [-2, -1],
  [-2, 1],
  [-1, -2],
  [-1, 2],
  [1, -2],
  [1, 2],
  [2, -1],
  [2, 1],
];

const ORTHO_DELTAS: ReadonlyArray<readonly [number, number]> = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
];

const DIAG_DELTAS: ReadonlyArray<readonly [number, number]> = [
  [-1, -1],
  [-1, 1],
  [1, -1],
  [1, 1],
];

const KING_DELTAS: ReadonlyArray<readonly [number, number]> = [
  ...ORTHO_DELTAS,
  ...DIAG_DELTAS,
];

function inBounds(file: number, rank: number): boolean {
  return file >= 0 && file < 8 && rank >= 0 && rank < 8;
}

function coordsToSquare(file: number, rank: number): Square {
  return indexToSquare(rank * 8 + file);
}

/**
 * Reconstructs the virtual piece placement after applying all queued `_preMoves`.
 * Opponent pieces remain where they currently stand unless replaced by a queued move.
 */
export function buildVirtualBoardAfterPreMoves(
  chess: Chess,
  preMoves: readonly QueuedPremove[]
): VirtualBoardMap {
  const map: VirtualBoardMap = new Map();
  const rows = chess.board();

  for (const row of rows) {
    for (const cell of row) {
      if (cell) {
        map.set(cell.square, { type: cell.type, color: cell.color });
      }
    }
  }

  for (const pm of preMoves) {
    const moving = map.get(pm.from);
    if (!moving) break;

    map.delete(pm.from);
    map.set(pm.to, {
      type: pm.promotion ?? moving.type,
      color: moving.color,
    });

    // Reflect castling rook displacements when chaining multiple premoves
    if (moving.type === "k") {
      if (moving.color === "w" && pm.from === "e1") {
        if (pm.to === "g1" && map.get("h1")?.type === "r") {
          map.delete("h1");
          map.set("f1", { type: "r", color: "w" });
        } else if (pm.to === "c1" && map.get("a1")?.type === "r") {
          map.delete("a1");
          map.set("d1", { type: "r", color: "w" });
        }
      } else if (moving.color === "b" && pm.from === "e8") {
        if (pm.to === "g8" && map.get("h8")?.type === "r") {
          map.delete("h8");
          map.set("f8", { type: "r", color: "b" });
        } else if (pm.to === "c8" && map.get("a8")?.type === "r") {
          map.delete("a8");
          map.set("d8", { type: "r", color: "b" });
        }
      }
    }
  }

  return map;
}

/**
 * Computes candidate premove target squares for a piece at `fromSq`
 * given the current board state and previously queued premoves.
 * Sliding rays stop before own-color pieces (since own pieces remain during
 * opponent's turn unless moved by an earlier premove) and pass through
 * opponent pieces in case those vacate or become recapture targets.
 */
export function getPremoveTargets(
  chess: Chess,
  preMoves: readonly QueuedPremove[],
  fromSq: Square,
  playerColor: Color = "w"
): Set<Square> {
  const targets = new Set<Square>();
  const virtualBoard = buildVirtualBoardAfterPreMoves(chess, preMoves);
  const piece = virtualBoard.get(fromSq);

  if (!piece || piece.color !== playerColor) {
    return targets;
  }

  const isOwn = (sq: Square): boolean =>
    virtualBoard.get(sq)?.color === playerColor;

  const fromIdx = squareToIndex(fromSq);
  const file = fromIdx & 7;
  const rank = fromIdx >> 3;

  const addIfAvailable = (f: number, r: number): boolean => {
    if (!inBounds(f, r)) return false;
    const sq = coordsToSquare(f, r);
    if (isOwn(sq)) return false;
    targets.add(sq);
    return true;
  };

  const castRays = (deltas: ReadonlyArray<readonly [number, number]>) => {
    for (const [df, dr] of deltas) {
      let f = file + df;
      let r = rank + dr;
      while (inBounds(f, r)) {
        const sq = coordsToSquare(f, r);
        if (isOwn(sq)) break;
        targets.add(sq);
        f += df;
        r += dr;
      }
    }
  };

  switch (piece.type) {
    case "p": {
      const dir = playerColor === "w" ? 1 : -1;
      const startRank = playerColor === "w" ? 1 : 6; // 0-indexed: rank '2'=1, rank '7'=6

      // Forward push (allowed onto empty or opponent-occupied square)
      const oneOk = addIfAvailable(file, rank + dir);
      if (rank === startRank && oneOk) {
        addIfAvailable(file, rank + 2 * dir);
      }

      // Diagonal captures & potential en passant targets
      addIfAvailable(file - 1, rank + dir);
      addIfAvailable(file + 1, rank + dir);
      break;
    }

    case "n": {
      for (const [df, dr] of KNIGHT_DELTAS) {
        addIfAvailable(file + df, rank + dr);
      }
      break;
    }

    case "b": {
      castRays(DIAG_DELTAS);
      break;
    }

    case "r": {
      castRays(ORTHO_DELTAS);
      break;
    }

    case "q": {
      castRays(KING_DELTAS);
      break;
    }

    case "k": {
      for (const [df, dr] of KING_DELTAS) {
        addIfAvailable(file + df, rank + dr);
      }

      const kingHome: Square = playerColor === "w" ? "e1" : "e8";
      const kingsideRook: Square = playerColor === "w" ? "h1" : "h8";
      const queensideRook: Square = playerColor === "w" ? "a1" : "a8";
      const rights = chess.getCastlingRights(playerColor);

      const kingMoved = preMoves.some((pm) => pm.from === kingHome);
      if (fromSq === kingHome && !kingMoved) {
        if (rights.k) {
          const rookIntact =
            virtualBoard.get(kingsideRook)?.type === "r" &&
            virtualBoard.get(kingsideRook)?.color === playerColor &&
            !preMoves.some((pm) => pm.from === kingsideRook);
          const fSq: Square = playerColor === "w" ? "f1" : "f8";
          const gSq: Square = playerColor === "w" ? "g1" : "g8";
          if (rookIntact && !isOwn(fSq) && !isOwn(gSq)) {
            targets.add(gSq);
          }
        }
        if (rights.q) {
          const rookIntact =
            virtualBoard.get(queensideRook)?.type === "r" &&
            virtualBoard.get(queensideRook)?.color === playerColor &&
            !preMoves.some((pm) => pm.from === queensideRook);
          const bSq: Square = playerColor === "w" ? "b1" : "b8";
          const cSq: Square = playerColor === "w" ? "c1" : "c8";
          const dSq: Square = playerColor === "w" ? "d1" : "d8";
          if (rookIntact && !isOwn(bSq) && !isOwn(cSq) && !isOwn(dSq)) {
            targets.add(cSq);
          }
        }
      }
      break;
    }
  }

  return targets;
}

/**
 * Checks whether queuing a premove from `fromSq` to `toSq` promotes a pawn.
 */
export function isPremovePromotion(
  chess: Chess,
  preMoves: readonly QueuedPremove[],
  fromSq: Square,
  toSq: Square,
  playerColor: Color = "w"
): boolean {
  const virtualBoard = buildVirtualBoardAfterPreMoves(chess, preMoves);
  const piece = virtualBoard.get(fromSq);
  if (!piece || piece.type !== "p" || piece.color !== playerColor) {
    return false;
  }
  return toSq[1] === (playerColor === "w" ? "8" : "1");
}

/**
 * Validates and appends a premove onto `_preMoves` (inspired by `bberkay/chess`
 * `handleOnPiecePreMoved`). Returns null if the target square cannot be premoved.
 */
export function handleOnPiecePreMoved(
  chess: Chess,
  currentQueue: readonly QueuedPremove[],
  from: Square,
  to: Square,
  promotion?: PieceSymbol,
  playerColor: Color = "w"
): QueuedPremove[] | null {
  const targets = getPremoveTargets(chess, currentQueue, from, playerColor);
  if (!targets.has(to)) {
    return null;
  }
  return [...currentQueue, { from, to, promotion }];
}

/**
 * Computes all squares belonging to queued premoves for `highlightPreMove`.
 */
export function getPreMoveHighlightedSquares(
  preMoves: readonly QueuedPremove[]
): Set<Square> {
  const highlighted = new Set<Square>();
  for (const pm of preMoves) {
    highlighted.add(pm.from);
    highlighted.add(pm.to);
  }
  return highlighted;
}

/**
 * Attempts to execute the next queued premove against the updated board state
 * once the opponent's turn completes (`playMove`).
 * Returns `null` if the queue is empty, the game ended, or the premove is illegal.
 */
export function validateAndConsumePremove(
  chessAfterOpponentMove: Chess,
  queue: readonly QueuedPremove[]
): ConsumedPremoveResult | null {
  if (queue.length === 0 || chessAfterOpponentMove.isGameOver()) {
    return null;
  }

  const [head, ...tail] = queue;
  const legal = chessAfterOpponentMove
    .moves({ square: head.from, verbose: true })
    .find(
      (m) =>
        m.to === head.to &&
        (!m.promotion || m.promotion === (head.promotion ?? "q"))
    );

  if (!legal) {
    return null;
  }

  const nextBoard = new Chess(
    chessAfterOpponentMove.fen({ forceEnpassantSquare: true })
  );
  const executed = nextBoard.move({
    from: head.from,
    to: head.to,
    promotion: legal.promotion,
  });

  return {
    move: executed,
    nextFen: nextBoard.fen({ forceEnpassantSquare: true }),
    remainingQueue: tail,
  };
}
