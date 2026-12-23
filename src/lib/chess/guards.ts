import { Chess, Move, PieceSymbol, Square } from "chess.js";
import type { TrapBookMode } from "./config";

const PIECE_VALUES: Record<PieceSymbol, number> = {
  p: 1,
  n: 3,
  b: 3,
  r: 5,
  q: 9,
  k: 0,
};

interface TrapLine {
  name: string;
  uciSeq: string;
}

const WHITE_TRAP_LINES: readonly TrapLine[] = [
  {
    name: "Fried Liver",
    uciSeq: "e2e4 e7e5 g1f3 b8c6 f1c4 g8f6 f3g5 d7d5 e4d5 f6d5 g5f7",
  },
  {
    name: "Danish Gambit",
    uciSeq: "e2e4 e7e5 d2d4 e5d4 c2c3 d4c3 f1c4",
  },
  {
    name: "Legal's Mate",
    uciSeq: "e2e4 e7e5 g1f3 b8c6 f1c4 d7d6 b1c3 c8g4 h2h3 g4h5 f3e5",
  },
  {
    name: "Wayward Queen",
    uciSeq: "e2e4 e7e5 d1h5 b8c6 f1c4",
  },
  {
    name: "Wayward Queen",
    uciSeq: "e2e4 e7e5 d1h5 g7g6 h5e5",
  },
];

const BLACK_TRAP_LINES: readonly TrapLine[] = [
  {
    name: "Englund Gambit",
    uciSeq: "d2d4 e7e5 d4e5 b8c6 g1f3 d8e7 c1f4 e7b4",
  },
  {
    name: "Stafford Gambit",
    uciSeq: "e2e4 e7e5 g1f3 g8f6 f3e5 b8c6 e5c6 d7c6",
  },
  {
    name: "Blackburne Shilling",
    uciSeq: "e2e4 e7e5 g1f3 b8c6 f1c4 c6d4 f3e5 d8g5",
  },
];

interface TrapBookEntry {
  uci: string;
  trapName: string;
}

function getEpdKey(board: Chess): string {
  return board.fen().split(" ").slice(0, 4).join(" ");
}

function compileTrapBook(): Map<string, TrapBookEntry[]> {
  const book = new Map<string, TrapBookEntry[]>();
  const groups: ReadonlyArray<{
    targetWhite: boolean;
    lines: readonly TrapLine[];
  }> = [
    { targetWhite: true, lines: WHITE_TRAP_LINES },
    { targetWhite: false, lines: BLACK_TRAP_LINES },
  ];

  for (const { targetWhite, lines } of groups) {
    for (const { name, uciSeq } of lines) {
      const b = new Chess();
      for (const uci of uciSeq.split(" ")) {
        const from = uci.slice(0, 2) as Square;
        const to = uci.slice(2, 4) as Square;
        const promotion =
          uci.length > 4 ? (uci[4] as PieceSymbol) : undefined;

        const legal = b
          .moves({ square: from, verbose: true })
          .find(
            (m) =>
              m.to === to &&
              (!m.promotion || m.promotion === (promotion ?? "q"))
          );
        if (!legal) break;

        const isWhiteTurn = b.turn() === "w";
        if (isWhiteTurn === targetWhite) {
          const key = `${getEpdKey(b)}|${isWhiteTurn ? "w" : "b"}`;
          const entries = book.get(key) ?? [];
          if (!entries.some((e) => e.uci === uci && e.trapName === name)) {
            entries.push({ uci, trapName: name });
            book.set(key, entries);
          }
        }

        b.move({ from, to, promotion: legal.promotion });
      }
    }
  }

  return book;
}

const TRAP_BOOK = compileTrapBook();

/**
 * Return a matching trap opening book move if `mode` enables the side to move.
 */
export function lookupTrapBookMove(
  board: Chess,
  mode: TrapBookMode = "off"
): { move: Move; trapName: string } | null {
  if (mode === "off") return null;
  const isWhite = board.turn() === "w";
  if (mode === "white" && !isWhite) return null;
  if (mode === "black" && isWhite) return null;

  const key = `${getEpdKey(board)}|${isWhite ? "w" : "b"}`;
  const entries = TRAP_BOOK.get(key);
  if (!entries || entries.length === 0) return null;

  const chosen = entries[Math.floor(Math.random() * entries.length)];
  const from = chosen.uci.slice(0, 2) as Square;
  const to = chosen.uci.slice(2, 4) as Square;
  const promotion =
    chosen.uci.length > 4 ? (chosen.uci[4] as PieceSymbol) : undefined;

  const legal = board
    .moves({ square: from, verbose: true })
    .find(
      (m) =>
        m.to === to &&
        (!m.promotion || m.promotion === (promotion ?? "q"))
    );

  return legal ? { move: legal, trapName: chosen.trapName } : null;
}

/**
 * Return a legal move that delivers immediate checkmate, if any.
 */
export function findMateInOne(board: Chess): Move | null {
  for (const move of board.moves({ verbose: true })) {
    board.move(move);
    const isMate = board.isCheckmate();
    board.undo();
    if (isMate) {
      return move;
    }
  }
  return null;
}

/**
 * Return true if playing `move` allows the opponent an immediate checkmate reply.
 */
export function allowsOpponentMateInOne(board: Chess, move: Move): boolean {
  board.move(move);
  try {
    if (board.isGameOver()) return false;
    return findMateInOne(board) !== null;
  } finally {
    board.undo();
  }
}

/**
 * 2-ply check: return true if `move` lets opponent win >= `threshold` material cleanly.
 */
export function hangsMaterial(
  board: Chess,
  move: Move,
  threshold = 4
): boolean {
  const ourColor = board.turn();
  board.move(move);
  try {
    if (board.isGameOver()) return false;

    for (const oppReply of board.moves({ verbose: true })) {
      const captured = board.get(oppReply.to);
      if (!captured || captured.color !== ourColor) continue;

      const lostVal = PIECE_VALUES[captured.type];
      if (lostVal < threshold) continue;

      board.move(oppReply);
      try {
        let bestRecapture = 0;
        for (const rec of board.moves({ verbose: true })) {
          if (rec.to === oppReply.to) {
            const attacker = board.get(oppReply.to);
            if (attacker) {
              bestRecapture = Math.max(
                bestRecapture,
                PIECE_VALUES[attacker.type]
              );
            }
          }
        }
        if (lostVal - bestRecapture >= threshold) {
          return true;
        }
      } finally {
        board.undo();
      }
    }
    return false;
  } finally {
    board.undo();
  }
}

/**
 * Return true if `move` allows the opponent a checking reply whose landing
 * piece simultaneously attacks one of our Queens or Rooks (King + Q/R fork).
 */
export function allowsOpponentForkCheck(board: Chess, move: Move): boolean {
  const ourColor = board.turn();
  board.move(move);
  try {
    if (board.isGameOver()) return false;
    const oppColor = board.turn();
    const majorTargets = [
      ...board.findPiece({ type: "q", color: ourColor }),
      ...board.findPiece({ type: "r", color: ourColor }),
    ];
    if (majorTargets.length === 0) return false;

    for (const oppReply of board.moves({ verbose: true })) {
      if (!oppReply.san.includes("+") && !oppReply.san.includes("#")) continue;

      board.move(oppReply);
      try {
        for (const targetSq of majorTargets) {
          if (targetSq === oppReply.to) continue; // captured, already handled by hangsMaterial
          if (board.attackers(targetSq, oppColor).includes(oppReply.to)) {
            return true;
          }
        }
      } finally {
        board.undo();
      }
    }
    return false;
  } finally {
    board.undo();
  }
}

/**
 * Port of `play.py` 2-ply safety filtering:
 * 1) Filter out moves allowing opponent Mate-in-1.
 * 2) Filter out moves hanging >=3 material (falling back to >=4 for Q/R).
 * 3) Filter out moves allowing a checking fork on King + Queen/Rook.
 */
export function applySafetyMask(
  board: Chess,
  baseMask: Uint8Array,
  idxToMove: Map<number, Move>
): Uint8Array {
  let mask = new Uint8Array(baseMask);

  // 1) Avoid opponent Mate-in-1
  const noMateMask = new Uint8Array(mask.length);
  let hasNoMate = false;
  for (const [idx, mv] of idxToMove) {
    if (mask[idx] === 1 && !allowsOpponentMateInOne(board, mv)) {
      noMateMask[idx] = 1;
      hasNoMate = true;
    }
  }
  if (hasNoMate) {
    mask = noMateMask;
  }

  // 2) Avoid hanging minor/major pieces (threshold=3, fallback threshold=4)
  for (const thresh of [3, 4]) {
    const safeMask = new Uint8Array(mask.length);
    let hasSafe = false;
    for (const [idx, mv] of idxToMove) {
      if (mask[idx] === 1 && !hangsMaterial(board, mv, thresh)) {
        safeMask[idx] = 1;
        hasSafe = true;
      }
    }
    if (hasSafe) {
      mask = safeMask;
      break;
    }
  }

  // 3) Avoid opponent checking forks on King + Queen/Rook
  const noForkMask = new Uint8Array(mask.length);
  let hasNoFork = false;
  for (const [idx, mv] of idxToMove) {
    if (mask[idx] === 1 && !allowsOpponentForkCheck(board, mv)) {
      noForkMask[idx] = 1;
      hasNoFork = true;
    }
  }
  if (hasNoFork) {
    return noForkMask;
  }

  return mask;
}
