"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Chess, Color, PieceSymbol, Square } from "chess.js";
import {
  ArrowLeft,
  ArrowUpDown,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Flag,
  Pause,
  Play,
  RotateCcw,
  Volume2,
  VolumeX,
  Zap,
} from "lucide-react";
import {
  CHESS_BOT_CONFIG,
  CHESS_BOT_PROFILES,
  type ChessBotAccent,
  type ChessBotId,
  getChessBotProfile,
} from "@/lib/chess/config";
import { nextGiftInterval, pickSantaGift, type SantaGift } from "@/lib/chess/santa";
import {
  preloadSantaGift,
  SANTA_GIFT_LEAD_MS,
  SANTA_GIFT_MS,
  SantaGiftOverlay,
  type SantaGiftPhase,
} from "./SantaGift";
import type { WorkerRequest, WorkerResponse } from "@/lib/chess/chessWorker";
import {
  computeThinkWaitMs,
  HumanTimeManager,
} from "@/lib/chess/timeManager";
import {
  buildVirtualBoardAfterPreMoves,
  getPreMoveHighlightedSquares,
  getPremoveTargets,
  handleOnPiecePreMoved,
  isPremovePromotion,
  type QueuedPremove,
  validateAndConsumePremove,
} from "@/lib/chess/premove";
import { ChessSoundPlayer } from "@/lib/chess/sound";
import { ChessPieceIcon } from "./ChessPieces";

interface ChessArenaProps {
  portfolioUrl?: string | null;
}

type BotStatus = "idle" | "loading" | "thinking" | "error";

interface ActiveDragState {
  from: Square;
  piece: { type: PieceSymbol; color: Color };
  squareSize: number;
  initialX: number;
  initialY: number;
}

interface PendingPromotion {
  from: Square;
  to: Square;
  isPremove: boolean;
}

interface MoveHistoryEntry {
  ply: number;
  fen: string;
  san: string;
  from: Square;
  to: Square;
  color: Color;
  durationSec: number;
  whiteEval: number;
  /** Piece Santa's gift removed right after this move. */
  gift?: { square: Square; piece: PieceSymbol };
}

interface MoveRow {
  moveNumber: number;
  white: MoveHistoryEntry;
  black?: MoveHistoryEntry;
}

const FILES = ["a", "b", "c", "d", "e", "f", "g", "h"] as const;
const RANKS = ["8", "7", "6", "5", "4", "3", "2", "1"] as const;
const PROMOTION_PIECES: PieceSymbol[] = ["q", "r", "b", "n"];
const INITIAL_FEN = new Chess().fen();
const INITIAL_CLOCK_MS = 10 * 60 * 1000;
const USERNAME_REGEX = /^[A-Za-z0-9_]{6,20}$/;

const BOT_ACCENT_STYLES: Record<
  ChessBotAccent,
  {
    selectedCard: string;
    pill: string;
  }
> = {
  emerald: {
    selectedCard:
      "border-white/80 bg-[#1c1c21] ring-1 ring-white/30 shadow-[0_0_28px_rgba(255,255,255,0.14)]",
    pill: "text-zinc-400",
  },
  amber: {
    selectedCard:
      "border-white/80 bg-[#1c1c21] ring-1 ring-white/30 shadow-[0_0_28px_rgba(255,255,255,0.14)]",
    pill: "text-zinc-400",
  },
  purple: {
    selectedCard:
      "border-white/80 bg-[#1c1c21] ring-1 ring-white/30 shadow-[0_0_28px_rgba(255,255,255,0.14)]",
    pill: "text-zinc-400",
  },
  cyan: {
    selectedCard:
      "border-white/80 bg-[#1c1c21] ring-1 ring-white/30 shadow-[0_0_28px_rgba(255,255,255,0.14)]",
    pill: "text-zinc-400",
  },
};

function isValidBotId(value: string | null): value is ChessBotId {
  return (
    value === "hershey-800" ||
    value === "santa-hershey" ||
    value === "scholar-1300" ||
    value === "trickster-1700" ||
    value === "prime-hershey" ||
    value === "martian-hershey"
  );
}

const pgnMove = ({ san, gift }: MoveHistoryEntry) =>
  gift ? `${san} {Santa's gift removes ${gift.piece.toUpperCase()}${gift.square}}` : san;

function buildPgnFromHistory(entries: MoveHistoryEntry[]): string {
  const parts: string[] = [];
  for (let i = 0; i < entries.length; i += 2) {
    const moveNum = Math.floor(i / 2) + 1;
    const white = entries[i];
    const black = entries[i + 1];
    parts.push(
      black ? `${moveNum}. ${pgnMove(white)} ${pgnMove(black)}` : `${moveNum}. ${pgnMove(white)}`
    );
  }
  return parts.join(" ");
}

function generateGameUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `chess-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function formatClock(ms: number): string {
  const clamped = Math.max(0, ms);
  if (clamped < 10_000) {
    const wholeTenths = Math.floor(clamped / 100);
    const secs = Math.floor(wholeTenths / 10);
    const tenths = wholeTenths % 10;
    return `0:${secs.toString().padStart(2, "0")}.${tenths}`;
  }
  const totalSeconds = Math.ceil(clamped / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds.toString().padStart(2, "0")}`;
}

function formatEvalLabel(whiteEval: number, chess: Chess): string {
  if (chess.isCheckmate()) {
    return chess.turn() === "b" ? "M#" : "-M#";
  }
  const clamped = Math.max(-0.96, Math.min(0.96, whiteEval));
  const pawnUnits = 3 * Math.atanh(clamped);
  if (Math.abs(pawnUnits) < 0.05) {
    return "+0.0";
  }
  const sign = pawnUnits > 0 ? "+" : "-";
  return `${sign}${Math.abs(pawnUnits).toFixed(1)}`;
}

function getGameOverMessage(
  chess: Chess,
  timeoutWinner: Color | null,
  resignedByPlayer: boolean,
  botDisplayName: string,
  playerColor: Color
): string | null {
  if (resignedByPlayer) return `Resigned — ${botDisplayName} wins!`;
  if (timeoutWinner === playerColor) return "Time out — You win!";
  if (timeoutWinner !== null) return `Time out — ${botDisplayName} wins!`;
  if (!chess.isGameOver()) return null;
  if (chess.isCheckmate()) {
    return chess.turn() !== playerColor
      ? "Checkmate — You win!"
      : `Checkmate — ${botDisplayName} wins!`;
  }
  if (chess.isStalemate()) return "Draw by stalemate";
  if (chess.isInsufficientMaterial()) return "Draw — Insufficient material";
  if (chess.isThreefoldRepetition()) return "Draw by threefold repetition";
  if (chess.isDrawByFiftyMoves()) return "Draw by fifty-move rule";
  return "Game over — Draw";
}

function FastModeLightningButton({
  fastMode,
  onToggle,
}: {
  fastMode: boolean;
  onToggle: () => void;
}) {
  const tooltipText =
    "Humanizes move time by default, toggle this one to make the bots play fast.";

  return (
    <div className="group/bolt relative flex items-center">
      <button
        type="button"
        onClick={onToggle}
        aria-pressed={fastMode}
        aria-label={
          fastMode
            ? "Fast move mode enabled (click for humanized timing)"
            : "Humanized move timing enabled (click for fast mode)"
        }
        title={tooltipText}
        className={`relative flex h-7 w-7 items-center justify-center rounded-md transition-all ${
          fastMode
            ? "bg-transparent hover:bg-cyan-500/10"
            : "bg-transparent hover:bg-white/[0.04]"
        }`}
      >
        <Zap
          className={`h-3.5 w-3.5 fill-current ${
            fastMode ? "bolt-cyan-glow" : "bolt-idle-glow"
          }`}
        />
      </button>

      <div
        role="tooltip"
        className="pointer-events-none absolute top-full right-0 z-40 mt-2 w-56 translate-y-1 rounded-lg border border-white/15 bg-[#18181f]/95 px-2.5 py-2 text-[11px] leading-snug text-zinc-200 opacity-0 shadow-xl backdrop-blur-md transition-all duration-150 group-hover/bolt:translate-y-0 group-hover/bolt:opacity-100"
      >
        {tooltipText}
      </div>
    </div>
  );
}

export default function ChessArena({ portfolioUrl }: ChessArenaProps) {
  const searchParams = useSearchParams();
  const initialQueryBot = searchParams.get("bot");
  const initialBot: ChessBotId = isValidBotId(initialQueryBot)
    ? initialQueryBot
    : "hershey-800";

  const [selectedBotId, setSelectedBotId] = useState<ChessBotId>(initialBot);
  const [previewBotId, setPreviewBotId] = useState<ChessBotId>(initialBot);
  const [hasStartedMatch, setHasStartedMatch] = useState(false);
  const [fastMode, setFastMode] = useState(false);
  const [manualFlip, setManualFlip] = useState(false);

  const [fen, setFen] = useState(INITIAL_FEN);
  const [historyEntries, setHistoryEntries] = useState<MoveHistoryEntry[]>([]);
  const [viewPly, setViewPly] = useState<number | null>(null);
  const [isReplaying, setIsReplaying] = useState(false);

  const [selectedSquare, setSelectedSquare] = useState<Square | null>(null);
  const [preMoves, setPreMoves] = useState<QueuedPremove[]>([]);
  const [pendingPromotion, setPendingPromotion] =
    useState<PendingPromotion | null>(null);
  const [activeDrag, setActiveDrag] = useState<ActiveDragState | null>(null);

  const [arrows, setArrows] = useState<{ from: Square; to: Square }[]>([]);
  const arrowStartRef = useRef<Square | null>(null);
  const arrowAnchorRef = useRef<Square | null>(null);

  const [botStatus, setBotStatus] = useState<BotStatus>("idle");
  const [botError, setBotError] = useState<string | null>(null);
  const [whiteEval, setWhiteEval] = useState<number>(0);

  const [whiteTimeMs, setWhiteTimeMs] = useState(INITIAL_CLOCK_MS);
  const [blackTimeMs, setBlackTimeMs] = useState(INITIAL_CLOCK_MS);
  const [clocksStarted, setClocksStarted] = useState(false);
  const [timeoutWinner, setTimeoutWinner] = useState<Color | null>(null);
  const [resignedByPlayer, setResignedByPlayer] = useState(false);
  const [muted, setMuted] = useState(false);
  const [username, setUsername] = useState<string | null>(null);
  const [showUsernamePrompt, setShowUsernamePrompt] = useState(false);
  const [usernamePromptMode, setUsernamePromptMode] = useState<"start" | "edit">(
    "start"
  );
  const [usernameDraft, setUsernameDraft] = useState("");
  const [usernameError, setUsernameError] = useState<string | null>(null);
  const [colorPreference, setColorPreference] = useState<"w" | "b" | "random">(
    "w"
  );
  const [playerColor, setPlayerColor] = useState<Color>("w");
  const [botRecords, setBotRecords] = useState<
    Record<string, { wins: number; draws: number; losses: number }>
  >(() =>
    Object.fromEntries(CHESS_BOT_PROFILES.map((p) => [p.id, { ...p.record }]))
  );

  const boardRef = useRef<HTMLDivElement>(null);
  const mobileMovesRef = useRef<HTMLDivElement>(null);
  const desktopMovesRef = useRef<HTMLDivElement>(null);
  const suppressNextClickRef = useRef(false);
  const dragGhostRef = useRef<HTMLDivElement | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const attemptMoveRef = useRef<
    (from: Square, to: Square, fromDrag?: boolean) => void
  >(() => {});
  const attemptPremoveRef = useRef<
    (from: Square, to: Square, fromDrag?: boolean) => void
  >(() => {});

  const workerRef = useRef<Worker | null>(null);
  const soundRef = useRef<ChessSoundPlayer | null>(null);
  const [santaGift, setSantaGift] = useState<{
    square: Square;
    phase: SantaGiftPhase;
  } | null>(null);
  const giftActiveRef = useRef(false);
  const santaMovesLeftRef = useRef(nextGiftInterval());
  const gameSessionRef = useRef(0);
  const gameUuidRef = useRef<string>(generateGameUuid());
  const gameCompletedRef = useRef(false);
  const requestIdRef = useRef(0);
  const botThinkingRef = useRef(false);
  const liveFenRef = useRef(INITIAL_FEN);
  const preMovesRef = useRef<QueuedPremove[]>([]);
  const historyRef = useRef<MoveHistoryEntry[]>([]);
  const whiteEvalRef = useRef(0);
  const timeoutWinnerRef = useRef<Color | null>(null);
  const resignedRef = useRef(false);
  const selectedBotIdRef = useRef<ChessBotId>(initialBot);
  const playerColorRef = useRef<Color>("w");
  const isBoardFlippedRef = useRef(false);
  const usernameRef = useRef<string | null>(null);
  const fastModeRef = useRef(false);
  const timeManagerRef = useRef<HumanTimeManager>(new HumanTimeManager());

  const turnStartedAtRef = useRef(0);
  const lastClockTickRef = useRef(0);
  const whiteTimeRef = useRef(INITIAL_CLOCK_MS);
  const blackTimeRef = useRef(INITIAL_CLOCK_MS);
  const displayedClockRef = useRef<{ w: string; b: string }>({
    w: formatClock(INITIAL_CLOCK_MS),
    b: formatClock(INITIAL_CLOCK_MS),
  });
  const lowTimePlayedRef = useRef<{ w: boolean; b: boolean }>({
    w: false,
    b: false,
  });

  const isBoardFlipped = (playerColor === "b") !== manualFlip;
  useEffect(() => {
    isBoardFlippedRef.current = isBoardFlipped;
  }, [isBoardFlipped]);

  const liveChess = useMemo(() => new Chess(fen), [fen]);
  const isViewingLive = viewPly === null || viewPly >= historyEntries.length;
  const activeEntry = useMemo(() => {
    if (isViewingLive) {
      return historyEntries[historyEntries.length - 1] ?? null;
    }
    if (viewPly === 0) return null;
    return historyEntries[viewPly - 1] ?? null;
  }, [historyEntries, isViewingLive, viewPly]);

  const displayedChess = useMemo(() => {
    if (isViewingLive) return liveChess;
    return new Chess(activeEntry ? activeEntry.fen : INITIAL_FEN);
  }, [activeEntry, isViewingLive, liveChess]);

  const displayedBoardMap = useMemo(() => {
    const botColor: Color = playerColor === "w" ? "b" : "w";
    if (!isViewingLive || liveChess.turn() !== botColor || preMoves.length === 0) {
      return buildVirtualBoardAfterPreMoves(displayedChess, []);
    }
    return buildVirtualBoardAfterPreMoves(liveChess, preMoves);
  }, [displayedChess, isViewingLive, liveChess, playerColor, preMoves]);

  const activeProfile = useMemo(
    () => getChessBotProfile(selectedBotId),
    [selectedBotId]
  );

  const displayedBotProfile = useMemo(
    () =>
      hasStartedMatch
        ? activeProfile
        : previewBotId
          ? getChessBotProfile(previewBotId)
          : null,
    [activeProfile, hasStartedMatch, previewBotId]
  );

  const gameOverMessage = useMemo(
    () =>
      getGameOverMessage(
        liveChess,
        timeoutWinner,
        resignedByPlayer,
        activeProfile.displayName,
        playerColor
      ),
    [activeProfile.displayName, liveChess, playerColor, resignedByPlayer, timeoutWinner]
  );

  const isGameOver = gameOverMessage !== null;
  const displayedEval = activeEntry
    ? activeEntry.whiteEval
    : isViewingLive
      ? whiteEval
      : 0;

  const evalWhitePercent = useMemo(() => {
    if (displayedChess.isCheckmate()) {
      return displayedChess.turn() === "b" ? 100 : 0;
    }
    return Math.max(4, Math.min(96, 50 + displayedEval * 46));
  }, [displayedChess, displayedEval]);

  const evalText = useMemo(
    () => formatEvalLabel(displayedEval, displayedChess),
    [displayedChess, displayedEval]
  );

  const activeTargetSource = useMemo<Square | null>(() => {
    if (!isViewingLive || isGameOver) return null;
    if (activeDrag) return activeDrag.from;
    return selectedSquare;
  }, [activeDrag, isGameOver, isViewingLive, selectedSquare]);

  const targetSquares = useMemo(() => {
    const targets = new Set<Square>();
    if (!activeTargetSource || !isViewingLive || isGameOver) return targets;

    if (liveChess.turn() === playerColor) {
      for (const mv of liveChess.moves({
        square: activeTargetSource,
        verbose: true,
      })) {
        targets.add(mv.to);
      }
      return targets;
    }

    return getPremoveTargets(liveChess, preMoves, activeTargetSource, playerColor);
  }, [activeTargetSource, isGameOver, isViewingLive, liveChess, playerColor, preMoves]);

  const premoveHighlightedSquares = useMemo(() => {
    if (!isViewingLive || isGameOver) return new Set<Square>();
    return getPreMoveHighlightedSquares(preMoves);
  }, [isGameOver, isViewingLive, preMoves]);

  const checkedKingSquare = useMemo<Square | null>(() => {
    if (!displayedChess.inCheck() || displayedChess.isCheckmate()) return null;
    const kings = displayedChess.findPiece({
      type: "k",
      color: displayedChess.turn(),
    });
    return kings[0] ?? null;
  }, [displayedChess]);

  const moveRows = useMemo<MoveRow[]>(() => {
    const rows: MoveRow[] = [];
    for (let i = 0; i < historyEntries.length; i += 2) {
      rows.push({
        moveNumber: Math.floor(i / 2) + 1,
        white: historyEntries[i],
        black: historyEntries[i + 1],
      });
    }
    return rows;
  }, [historyEntries]);

  const currentHighlightedPly = isViewingLive
    ? historyEntries.length
    : (viewPly ?? 0);

  useEffect(() => {
    turnStartedAtRef.current = performance.now();
    lastClockTickRef.current = performance.now();

    const player = new ChessSoundPlayer();
    player.preload();
    soundRef.current = player;
  }, []);

  useEffect(() => {
    if (isViewingLive) {
      for (const list of [mobileMovesRef.current, desktopMovesRef.current]) {
        list?.scrollTo({ top: list.scrollHeight, behavior: "smooth" });
      }
    }
  }, [historyEntries.length, isViewingLive]);

  useEffect(() => {
    const worker = new Worker(
      new URL("@/lib/chess/chessWorker.ts", import.meta.url),
      { type: "module" }
    );
    workerRef.current = worker;

    const handleWorkerMessage = (event: MessageEvent<WorkerResponse>) => {
      const msg = event.data;
      if (msg.type === "status") {
        if (msg.status === "loading") {
          setBotStatus("loading");
        } else if (msg.status === "thinking") {
          setBotStatus("thinking");
        } else if (msg.status === "ready") {
          setBotStatus((prev) => (prev === "loading" ? "idle" : prev));
        }
        return;
      }

      if (msg.type === "error") {
        botThinkingRef.current = false;
        setBotStatus("error");
        setBotError(msg.message);
      }
    };

    worker.addEventListener("message", handleWorkerMessage);
    worker.postMessage({
      type: "preload",
      botId: selectedBotIdRef.current,
    } satisfies WorkerRequest);

    return () => {
      worker.removeEventListener("message", handleWorkerMessage);
      worker.terminate();
      workerRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!clocksStarted || isGameOver) return;

    lastClockTickRef.current = performance.now();

    const timerId = window.setInterval(() => {
      const now = performance.now();
      const dt = Math.max(0, now - lastClockTickRef.current);
      lastClockTickRef.current = now;

      if (timeoutWinnerRef.current || resignedRef.current || giftActiveRef.current) return;

      const turn: Color = liveFenRef.current.split(" ")[1] === "b" ? "b" : "w";
      if (turn === "w") {
        const prevMs = whiteTimeRef.current;
        const nextMs = Math.max(0, prevMs - dt);
        whiteTimeRef.current = nextMs;
        const nextLabel = formatClock(nextMs);
        const crossedLow = prevMs > 10_000 && nextMs <= 10_000;
        if (
          nextLabel !== displayedClockRef.current.w ||
          crossedLow ||
          nextMs === 0
        ) {
          displayedClockRef.current.w = nextLabel;
          setWhiteTimeMs(nextMs);
        }

        if (nextMs <= 10_000 && nextMs > 0 && !lowTimePlayedRef.current.w) {
          lowTimePlayedRef.current.w = true;
          soundRef.current?.play("tenseconds");
        }
        if (nextMs === 0) {
          timeoutWinnerRef.current = "b";
          setTimeoutWinner("b");
          preMovesRef.current = [];
          setPreMoves([]);
          setSelectedSquare(null);
          setPendingPromotion(null);
          soundRef.current?.play("game-end");
        }
      } else {
        const prevMs = blackTimeRef.current;
        const nextMs = Math.max(0, prevMs - dt);
        blackTimeRef.current = nextMs;
        const nextLabel = formatClock(nextMs);
        const crossedLow = prevMs > 10_000 && nextMs <= 10_000;
        if (
          nextLabel !== displayedClockRef.current.b ||
          crossedLow ||
          nextMs === 0
        ) {
          displayedClockRef.current.b = nextLabel;
          setBlackTimeMs(nextMs);
        }

        if (nextMs <= 10_000 && nextMs > 0 && !lowTimePlayedRef.current.b) {
          lowTimePlayedRef.current.b = true;
          soundRef.current?.play("tenseconds");
        }
        if (nextMs === 0) {
          timeoutWinnerRef.current = "w";
          setTimeoutWinner("w");
          preMovesRef.current = [];
          setPreMoves([]);
          setSelectedSquare(null);
          setPendingPromotion(null);
          soundRef.current?.play("game-end");
        }
      }
    }, 100);

    return () => window.clearInterval(timerId);
  }, [clocksStarted, isGameOver]);

  useEffect(() => {
    if (!isReplaying) return;

    const timerId = window.setTimeout(() => {
      const total = historyEntries.length;
      const current = viewPly ?? total;
      const next = current + 1;
      if (next >= total) {
        setViewPly(null);
        setIsReplaying(false);
      } else {
        setViewPly(next);
      }
    }, 650);

    return () => window.clearTimeout(timerId);
  }, [historyEntries.length, isReplaying, viewPly]);

  const syncPreMoves = useCallback((nextQueue: QueuedPremove[]) => {
    preMovesRef.current = nextQueue;
    setPreMoves(nextQueue);
  }, []);

  /** Highlight, drop, explode, then hand the turn back through `done`. */
  const playSantaGift = useCallback(
    (gift: SantaGift, session: number, done: () => void) => {
      const step = (ms: number, next: () => void) => {
        window.setTimeout(() => {
          // A rematch resets everything itself; resigning only needs a cleanup.
          if (session !== gameSessionRef.current) return;
          if (resignedRef.current) {
            giftActiveRef.current = false;
            setSantaGift(null);
            return;
          }
          next();
        }, ms);
      };
      const show = (phase: SantaGiftPhase) => setSantaGift({ square: gift.square, phase });

      giftActiveRef.current = true;
      botThinkingRef.current = true; // blocks player moves until the gift is done
      dragCleanupRef.current?.();
      setActiveDrag(null);
      setSelectedSquare(null);
      setPendingPromotion((prev) => (prev?.isPremove ? null : prev));
      setViewPly(null);
      setIsReplaying(false);

      step(SANTA_GIFT_LEAD_MS, () => {
        show("highlight");
        soundRef.current?.play("gift-jingle");
      });

      step(SANTA_GIFT_LEAD_MS + SANTA_GIFT_MS.highlight, () => {
        show("fall");
        step(SANTA_GIFT_MS.fall, () => {
          const entries = historyRef.current;
          const updated = [
            ...entries.slice(0, -1),
            {
              ...entries[entries.length - 1],
              fen: gift.fen,
              gift: { square: gift.square, piece: gift.piece },
            },
          ];
          liveFenRef.current = gift.fen;
          historyRef.current = updated;
          setFen(gift.fen);
          setHistoryEntries(updated);
          show("impact");
          soundRef.current?.play("gift-explosion");

          step(SANTA_GIFT_MS.impact, () => {
            setSantaGift(null);
            giftActiveRef.current = false;
            botThinkingRef.current = false;
            turnStartedAtRef.current = performance.now();
            lastClockTickRef.current = performance.now();
            done();
          });
        });
      });
    },
    []
  );

  useEffect(() => {
    if (getChessBotProfile(selectedBotId).engineType === "santa") preloadSantaGift();
  }, [selectedBotId]);

  const requestBotMove = useCallback(
    (boardAfterWhiteFen: string) => {
      const worker = workerRef.current;
      const boardAfterWhite = new Chess(boardAfterWhiteFen);
      if (
        !worker ||
        boardAfterWhite.isGameOver() ||
        timeoutWinnerRef.current !== null ||
        resignedRef.current
      ) {
        return;
      }

      const capturedSession = gameSessionRef.current;
      const reqId = ++requestIdRef.current;
      botThinkingRef.current = true;
      setBotError(null);

      const startedAt = performance.now();

      const onReply = (event: MessageEvent<WorkerResponse>) => {
        const data = event.data;
        if (data.type !== "move" || data.requestId !== reqId) return;
        worker.removeEventListener("message", onReply);

        if (
          capturedSession !== gameSessionRef.current ||
          timeoutWinnerRef.current !== null ||
          resignedRef.current
        ) {
          botThinkingRef.current = false;
          return;
        }

        const elapsedMs = performance.now() - startedAt;
        let remainingDelay: number;

        if (fastModeRef.current) {
          const targetFastMs =
            CHESS_BOT_CONFIG.minFastDelayMs +
            Math.random() *
              (CHESS_BOT_CONFIG.maxFastDelayMs -
                CHESS_BOT_CONFIG.minFastDelayMs);
          remainingDelay = Math.max(0, targetFastMs - elapsedMs);
        } else {
          const boardBeforeBot = new Chess(boardAfterWhiteFen);
          const probeBoard = new Chess(boardAfterWhiteFen);
          const from = data.uci.slice(0, 2) as Square;
          const to = data.uci.slice(2, 4) as Square;
          const promotion =
            data.uci.length > 4 ? (data.uci[4] as PieceSymbol) : undefined;
          const candidateMove = probeBoard.move({ from, to, promotion });

          const clampedVal = Math.max(-0.96, Math.min(0.96, data.value));

          const humanColor: Color = playerColorRef.current;
          const botColor: Color = humanColor === "w" ? "b" : "w";
          const lastEntry = historyRef.current[historyRef.current.length - 1];
          const oppThinkSec =
            lastEntry?.color === humanColor ? lastEntry.durationSec : 0;
          const lastOpponentTo =
            lastEntry?.color === humanColor ? lastEntry.to : null;

          timeManagerRef.current.sync(
            (botColor === "w" ? whiteTimeRef.current : blackTimeRef.current) / 1000
          );
          const plan = timeManagerRef.current.sampleDecision(
            boardBeforeBot,
            {
              move: candidateMove,
              evalPawns: 3 * Math.atanh(clampedVal),
              clearBest: data.clear,
              lastOpponentTo,
              lastOpponentWasCapture:
                lastOpponentTo !== null && lastEntry.san.includes("x"),
            },
            oppThinkSec,
            (humanColor === "w" ? whiteTimeRef.current : blackTimeRef.current) / 1000
          );
          remainingDelay = computeThinkWaitMs(plan, elapsedMs);
        }

        window.setTimeout(() => {
          if (
            capturedSession !== gameSessionRef.current ||
            timeoutWinnerRef.current !== null ||
            resignedRef.current
          ) {
            botThinkingRef.current = false;
            return;
          }

          const nextBoard = new Chess(boardAfterWhiteFen);
          const from = data.uci.slice(0, 2) as Square;
          const to = data.uci.slice(2, 4) as Square;
          const promotion =
            data.uci.length > 4 ? (data.uci[4] as PieceSymbol) : undefined;

          const executed = nextBoard.move({ from, to, promotion });
          botThinkingRef.current = false;
          setBotStatus("idle");

          const durationSec = Math.max(
            0.1,
            Number(
              ((performance.now() - turnStartedAtRef.current) / 1000).toFixed(1)
            )
          );
          turnStartedAtRef.current = performance.now();
          lastClockTickRef.current = performance.now();

          const botColor: Color = playerColorRef.current === "w" ? "b" : "w";
          const evalForWhite = nextBoard.isCheckmate()
            ? botColor === "w"
              ? 1
              : -1
            : nextBoard.isDraw()
              ? 0
              : Math.max(
                  -1,
                  Math.min(1, botColor === "w" ? data.value : -data.value)
                );

          const nextFen = nextBoard.fen({ forceEnpassantSquare: true });
          const nextEntry: MoveHistoryEntry = {
            ply: historyRef.current.length + 1,
            fen: nextFen,
            san: executed.san,
            from: executed.from,
            to: executed.to,
            color: botColor,
            durationSec,
            whiteEval: evalForWhite,
          };

          const updatedHistory = [...historyRef.current, nextEntry];
          liveFenRef.current = nextFen;
          historyRef.current = updatedHistory;
          whiteEvalRef.current = evalForWhite;

          setFen(nextFen);
          setHistoryEntries(updatedHistory);
          setWhiteEval(evalForWhite);

          soundRef.current?.playForMove(executed, nextBoard, true);

          const runQueuedPremove = (board: Chess) => {
          const queued = preMovesRef.current;
          if (
            queued.length > 0 &&
            !board.isGameOver() &&
            timeoutWinnerRef.current === null &&
            !resignedRef.current
          ) {
            const consumed = validateAndConsumePremove(board, queued);
            if (consumed) {
              window.setTimeout(() => {
                if (
                  capturedSession !== gameSessionRef.current ||
                  timeoutWinnerRef.current !== null ||
                  resignedRef.current ||
                  preMovesRef.current.length === 0
                ) {
                  return;
                }

                const afterPreBoard = new Chess(consumed.nextFen);
                const preEntry: MoveHistoryEntry = {
                  ply: historyRef.current.length + 1,
                  fen: consumed.nextFen,
                  san: consumed.move.san,
                  from: consumed.move.from,
                  to: consumed.move.to,
                  color: playerColorRef.current,
                  durationSec: 0.1,
                  whiteEval: whiteEvalRef.current,
                };

                const nextEntries = [...historyRef.current, preEntry];
                liveFenRef.current = consumed.nextFen;
                historyRef.current = nextEntries;
                turnStartedAtRef.current = performance.now();
                lastClockTickRef.current = performance.now();

                syncPreMoves(consumed.remainingQueue);
                setFen(consumed.nextFen);
                setHistoryEntries(nextEntries);
                setSelectedSquare(null);
                setPendingPromotion(null);
                setViewPly(null);
                setIsReplaying(false);

                soundRef.current?.playForMove(
                  consumed.move,
                  afterPreBoard,
                  false
                );

                if (!afterPreBoard.isGameOver()) {
                  requestBotMove(consumed.nextFen);
                }
              }, 75);
            } else {
              syncPreMoves([]);
              setSelectedSquare(null);
              setPendingPromotion((prev) => (prev?.isPremove ? null : prev));
            }
          }
          };

          let gift: SantaGift | null = null;
          if (
            getChessBotProfile(selectedBotIdRef.current).engineType === "santa" &&
            !nextBoard.isGameOver() &&
            --santaMovesLeftRef.current <= 0
          ) {
            santaMovesLeftRef.current = nextGiftInterval();
            gift = pickSantaGift(nextFen, botColor);
          }

          if (gift) {
            const { fen: giftFen } = gift;
            playSantaGift(gift, capturedSession, () =>
              runQueuedPremove(new Chess(giftFen))
            );
          } else {
            runQueuedPremove(nextBoard);
          }
        }, remainingDelay);
      };

      worker.addEventListener("message", onReply);
      const moveHistory = historyRef.current.map((e) => {
        const promoMatch = e.san.match(/=([QRBN])/);
        return `${e.from}${e.to}${promoMatch ? promoMatch[1].toLowerCase() : ""}`;
      });
      worker.postMessage({
        type: "move",
        requestId: reqId,
        fen: boardAfterWhiteFen,
        botId: selectedBotIdRef.current,
        moveHistory,
      } satisfies WorkerRequest);
    },
    [playSantaGift, syncPreMoves]
  );

  const commitPlayerMove = useCallback(
    (from: Square, to: Square, promotion?: PieceSymbol) => {
      if (timeoutWinnerRef.current !== null || resignedRef.current) return;
      const humanColor = playerColorRef.current;
      const currentBoard = new Chess(liveFenRef.current);
      if (
        botThinkingRef.current ||
        currentBoard.isGameOver() ||
        currentBoard.turn() !== humanColor
      ) {
        return;
      }

      const nextBoard = new Chess(
        currentBoard.fen({ forceEnpassantSquare: true })
      );
      const matching = nextBoard
        .moves({ square: from, verbose: true })
        .filter((m) => m.to === to);
      if (matching.length === 0) return;

      const moved = nextBoard.move({ from, to, promotion });
      const durationSec = Math.max(
        0.1,
        Number(((performance.now() - turnStartedAtRef.current) / 1000).toFixed(1))
      );
      turnStartedAtRef.current = performance.now();
      lastClockTickRef.current = performance.now();

      const nextFen = nextBoard.fen({ forceEnpassantSquare: true });
      const nextWhiteEval = nextBoard.isCheckmate()
        ? humanColor === "w"
          ? 1
          : -1
        : nextBoard.isDraw()
          ? 0
          : whiteEvalRef.current;

      const entry: MoveHistoryEntry = {
        ply: historyRef.current.length + 1,
        fen: nextFen,
        san: moved.san,
        from: moved.from,
        to: moved.to,
        color: humanColor,
        durationSec,
        whiteEval: nextWhiteEval,
      };

      const nextEntries = [...historyRef.current, entry];
      liveFenRef.current = nextFen;
      historyRef.current = nextEntries;
      whiteEvalRef.current = nextWhiteEval;

      setFen(nextFen);
      setHistoryEntries(nextEntries);
      setWhiteEval(nextWhiteEval);
      setClocksStarted(true);
      setSelectedSquare(null);
      setPendingPromotion(null);
      setViewPly(null);
      setIsReplaying(false);
      syncPreMoves([]);

      soundRef.current?.playForMove(moved, nextBoard, false);

      if (!nextBoard.isGameOver()) {
        requestBotMove(nextFen);
      }
    },
    [requestBotMove, syncPreMoves]
  );

  const enqueuePremove = useCallback(
    (from: Square, to: Square, promotion?: PieceSymbol) => {
      const humanColor = playerColorRef.current;
      const botColor: Color = humanColor === "w" ? "b" : "w";
      const currentBoard = new Chess(liveFenRef.current);
      if (
        timeoutWinnerRef.current !== null ||
        resignedRef.current ||
        currentBoard.isGameOver() ||
        currentBoard.turn() !== botColor
      ) {
        return;
      }

      const nextQueue = handleOnPiecePreMoved(
        currentBoard,
        preMovesRef.current,
        from,
        to,
        promotion,
        humanColor
      );

      if (!nextQueue) {
        soundRef.current?.play("illegal");
        return;
      }

      syncPreMoves(nextQueue);
      setSelectedSquare(null);
      setPendingPromotion(null);
      soundRef.current?.play("premove");
    },
    [syncPreMoves]
  );

  const attemptMove = useCallback(
    (from: Square, to: Square, fromDrag = false) => {
      const currentBoard = new Chess(liveFenRef.current);
      if (
        timeoutWinnerRef.current !== null ||
        resignedRef.current ||
        botThinkingRef.current ||
        currentBoard.isGameOver() ||
        currentBoard.turn() !== playerColorRef.current
      ) {
        return;
      }

      const matching = currentBoard
        .moves({ square: from, verbose: true })
        .filter((m) => m.to === to);
      if (matching.length === 0) {
        if (fromDrag) soundRef.current?.play("illegal");
        return;
      }

      if (matching.some((m) => m.promotion)) {
        setPendingPromotion({ from, to, isPremove: false });
        setSelectedSquare(null);
        return;
      }

      commitPlayerMove(from, to);
    },
    [commitPlayerMove]
  );

  const attemptPremove = useCallback(
    (from: Square, to: Square, fromDrag = false) => {
      const humanColor = playerColorRef.current;
      const botColor: Color = humanColor === "w" ? "b" : "w";
      const currentBoard = new Chess(liveFenRef.current);
      if (
        timeoutWinnerRef.current !== null ||
        resignedRef.current ||
        currentBoard.isGameOver() ||
        currentBoard.turn() !== botColor
      ) {
        return;
      }

      const targets = getPremoveTargets(
        currentBoard,
        preMovesRef.current,
        from,
        humanColor
      );
      if (!targets.has(to)) {
        if (fromDrag) soundRef.current?.play("illegal");
        return;
      }

      if (
        isPremovePromotion(
          currentBoard,
          preMovesRef.current,
          from,
          to,
          humanColor
        )
      ) {
        setPendingPromotion({ from, to, isPremove: true });
        setSelectedSquare(null);
        return;
      }

      enqueuePremove(from, to);
    },
    [enqueuePremove]
  );

  const handlePromotionChoice = (promo: PieceSymbol) => {
    if (!pendingPromotion) return;
    const currentBoard = new Chess(liveFenRef.current);
    if (
      currentBoard.turn() === playerColorRef.current &&
      !currentBoard.isGameOver()
    ) {
      commitPlayerMove(pendingPromotion.from, pendingPromotion.to, promo);
    } else {
      enqueuePremove(pendingPromotion.from, pendingPromotion.to, promo);
    }
  };

  const clearQueuedPremoves = useCallback(() => {
    if (preMovesRef.current.length > 0 || selectedSquare !== null) {
      syncPreMoves([]);
      setSelectedSquare(null);
    }
    setPendingPromotion((prev) => (prev?.isPremove ? null : prev));
  }, [selectedSquare, syncPreMoves]);

  const handleSquareClick = (sq: Square) => {
    if (suppressNextClickRef.current) {
      suppressNextClickRef.current = false;
      return;
    }
    if (!hasStartedMatch || !isViewingLive || isGameOver) return;

    const currentBoard = new Chess(liveFenRef.current);
    const turn = currentBoard.turn();

    if (selectedSquare) {
      if (selectedSquare === sq) {
        setSelectedSquare(null);
        return;
      }
      if (targetSquares.has(sq)) {
        if (turn === playerColorRef.current) {
          attemptMove(selectedSquare, sq);
        } else {
          attemptPremove(selectedSquare, sq);
        }
        return;
      }
    }

    const piece = displayedBoardMap.get(sq);
    if (
      turn !== playerColorRef.current &&
      preMovesRef.current.length > 0 &&
      (premoveHighlightedSquares.has(sq) ||
        !piece ||
        piece.color !== playerColorRef.current)
    ) {
      clearQueuedPremoves();
      return;
    }

    if (piece && piece.color === playerColorRef.current) {
      setSelectedSquare(sq);
    } else {
      setSelectedSquare(null);
    }
  };

  const getSquareFromPoint = useCallback(
    (clientX: number, clientY: number): Square | null => {
      const boardEl = boardRef.current;
      if (!boardEl) return null;
      const rect = boardEl.getBoundingClientRect();
      if (
        clientX < rect.left ||
        clientX > rect.right ||
        clientY < rect.top ||
        clientY > rect.bottom
      ) {
        return null;
      }
      const col = Math.floor(((clientX - rect.left) / rect.width) * 8);
      const row = Math.floor(((clientY - rect.top) / rect.height) * 8);
      if (col < 0 || col > 7 || row < 0 || row > 7) return null;
      const flipped = isBoardFlippedRef.current;
      const file = FILES[flipped ? 7 - col : col];
      const rank = RANKS[flipped ? 7 - row : row];
      return `${file}${rank}` as Square;
    },
    []
  );

  // Right-drag, or right-click two squares, to draw an arrow. Left press clears.
  const handleArrowPointerDown = (e: React.PointerEvent) => {
    if (e.button === 2) {
      arrowStartRef.current = getSquareFromPoint(e.clientX, e.clientY);
    } else if (e.button === 0) {
      arrowAnchorRef.current = null;
      setArrows([]);
    }
  };

  const handleArrowPointerUp = (e: React.PointerEvent) => {
    const start = arrowStartRef.current;
    if (e.button !== 2 || !start) return;
    arrowStartRef.current = null;
    const end = getSquareFromPoint(e.clientX, e.clientY);
    if (!end) return;

    const from = end !== start ? start : arrowAnchorRef.current;
    if (!from || from === end) {
      arrowAnchorRef.current = from ? null : end;
      return;
    }
    arrowAnchorRef.current = null;
    setArrows((prev) => {
      const rest = prev.filter((a) => a.from !== from || a.to !== end);
      // Drawing the same arrow again removes it
      return rest.length < prev.length ? rest : [...prev, { from, to: end }];
    });
  };

  useEffect(() => {
    attemptMoveRef.current = attemptMove;
    attemptPremoveRef.current = attemptPremove;
  }, [attemptMove, attemptPremove]);

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
    };
  }, []);

  const handlePiecePointerDown = (
    e: React.PointerEvent,
    sq: Square,
    piece: { type: PieceSymbol; color: Color }
  ) => {
    if (
      e.button !== 0 ||
      !hasStartedMatch ||
      !isViewingLive ||
      isGameOver ||
      piece.color !== playerColorRef.current
    ) {
      return;
    }

    dragCleanupRef.current?.();

    const startX = e.clientX;
    const startY = e.clientY;
    const rect = boardRef.current?.getBoundingClientRect();
    const squareSize = rect ? rect.width / 8 : 68;
    let isActive = false;

    const cleanup = () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
      if (dragCleanupRef.current === cleanup) {
        dragCleanupRef.current = null;
      }
    };

    const onPointerMove = (ev: PointerEvent) => {
      if (!isActive) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) <= 6) {
          return;
        }
        isActive = true;
        setSelectedSquare(sq);
        setActiveDrag({
          from: sq,
          piece,
          squareSize,
          initialX: ev.clientX,
          initialY: ev.clientY,
        });
        return;
      }
      if (dragGhostRef.current) {
        dragGhostRef.current.style.transform = `translate3d(${ev.clientX}px, ${ev.clientY}px, 0) translate(-50%, -50%)`;
      }
    };

    const onPointerUp = (ev: PointerEvent) => {
      cleanup();
      if (!isActive) return;

      suppressNextClickRef.current = true;
      setActiveDrag(null);
      const targetSq = getSquareFromPoint(ev.clientX, ev.clientY);
      if (targetSq && targetSq !== sq) {
        const liveTurn: Color =
          liveFenRef.current.split(" ")[1] === "b" ? "b" : "w";
        if (liveTurn === playerColorRef.current) {
          attemptMoveRef.current(sq, targetSq, true);
        } else {
          attemptPremoveRef.current(sq, targetSq, true);
        }
      }
    };

    dragCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
  };

  const refreshBotRecords = useCallback(async () => {
    try {
      const res = await fetch("/api/chess-games", { cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json()) as {
        records?: Record<string, { wins: number; draws: number; losses: number }>;
      };
      if (data.records) {
        setBotRecords((prev) => {
          const next = { ...prev };
          for (const profile of CHESS_BOT_PROFILES) {
            next[profile.id] = data.records?.[profile.id] ?? {
              wins: 0,
              draws: 0,
              losses: 0,
            };
          }
          return next;
        });
      }
    } catch {
      // ignore fetch errors
    }
  }, []);

  useEffect(() => {
    try {
      const saved = localStorage.getItem("chess_username");
      if (saved && USERNAME_REGEX.test(saved.trim())) {
        const clean = saved.trim();
        usernameRef.current = clean;
        setUsername(clean);
      }
    } catch {
      // ignore storage errors
    }
    void refreshBotRecords();
  }, [refreshBotRecords]);

  const syncGameSnapshot = useCallback(
    (
      statusOverride?: "in_progress" | "completed" | "abandoned",
      keepalive = false
    ) => {
      const moves = historyRef.current;
      if (moves.length === 0) return;

      const board = new Chess(liveFenRef.current);
      const winnerByTimeout = timeoutWinnerRef.current;
      const didResign = resignedRef.current;
      const finished = didResign || winnerByTimeout !== null || board.isGameOver();

      let status: "in_progress" | "completed" | "abandoned" =
        statusOverride ?? (finished ? "completed" : "in_progress");
      let result: string | null = null;
      let termination: string | null = null;

      if (didResign) {
        status = "completed";
        result = playerColorRef.current === "w" ? "0-1" : "1-0";
        termination = "resignation";
      } else if (winnerByTimeout) {
        status = "completed";
        result = winnerByTimeout === "w" ? "1-0" : "0-1";
        termination = "timeout";
      } else if (board.isCheckmate()) {
        status = "completed";
        result = board.turn() === "b" ? "1-0" : "0-1";
        termination = "checkmate";
      } else if (board.isStalemate()) {
        status = "completed";
        result = "1/2-1/2";
        termination = "stalemate";
      } else if (board.isDraw()) {
        status = "completed";
        result = "1/2-1/2";
        termination = "draw";
      } else if (status === "abandoned") {
        termination = "abandoned";
      }

      if (status === "completed") {
        gameCompletedRef.current = true;
      }

      const payload = {
        session_id: gameUuidRef.current,
        bot_id: selectedBotIdRef.current,
        player_color: playerColorRef.current,
        player_name: usernameRef.current ?? username,
        status,
        result,
        termination,
        pgn: buildPgnFromHistory(moves),
        moves: moves.map((m) => ({
          ply: m.ply,
          san: m.san,
          from: m.from,
          to: m.to,
          fen: m.fen,
          durationSec: m.durationSec,
          whiteEval: m.whiteEval,
          gift: m.gift,
        })),
        move_count: moves.length,
        final_fen: liveFenRef.current,
      };

      void fetch("/api/chess-games", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        keepalive,
      })
        .then(() => {
          if (status === "completed") {
            void refreshBotRecords();
          }
        })
        .catch(() => {
          // Non-blocking: never interrupt gameplay
        });
    },
    [refreshBotRecords, username]
  );

  useEffect(() => {
    if (historyEntries.length === 0) return;
    syncGameSnapshot(isGameOver ? "completed" : "in_progress");
  }, [historyEntries, isGameOver, syncGameSnapshot]);

  useEffect(() => {
    const handleBeforeUnload = () => {
      if (historyRef.current.length > 0 && !gameCompletedRef.current) {
        syncGameSnapshot("abandoned", true);
      }
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => {
      window.removeEventListener("beforeunload", handleBeforeUnload);
      if (historyRef.current.length > 0 && !gameCompletedRef.current) {
        syncGameSnapshot("abandoned", true);
      }
    };
  }, [syncGameSnapshot]);

  const handlePlayAgain = useCallback(() => {
    if (historyRef.current.length > 0 && !gameCompletedRef.current) {
      syncGameSnapshot("abandoned", true);
    }
    gameSessionRef.current += 1;
    gameUuidRef.current = generateGameUuid();
    gameCompletedRef.current = false;
    botThinkingRef.current = false;
    giftActiveRef.current = false;
    santaMovesLeftRef.current = nextGiftInterval();
    setSantaGift(null);
    liveFenRef.current = INITIAL_FEN;
    historyRef.current = [];
    preMovesRef.current = [];
    whiteEvalRef.current = 0;
    timeoutWinnerRef.current = null;
    resignedRef.current = false;
    whiteTimeRef.current = INITIAL_CLOCK_MS;
    blackTimeRef.current = INITIAL_CLOCK_MS;
    displayedClockRef.current = {
      w: formatClock(INITIAL_CLOCK_MS),
      b: formatClock(INITIAL_CLOCK_MS),
    };
    timeManagerRef.current.reset();
    lowTimePlayedRef.current = { w: false, b: false };
    turnStartedAtRef.current = performance.now();
    lastClockTickRef.current = performance.now();

    dragCleanupRef.current?.();
    setFen(INITIAL_FEN);
    setHistoryEntries([]);
    setViewPly(null);
    setIsReplaying(false);
    setSelectedSquare(null);
    setPreMoves([]);
    setPendingPromotion(null);
    setActiveDrag(null);
    setArrows([]);
    arrowAnchorRef.current = null;
    setBotError(null);
    setBotStatus("idle");
    setWhiteEval(0);
    setWhiteTimeMs(INITIAL_CLOCK_MS);
    setBlackTimeMs(INITIAL_CLOCK_MS);
    setClocksStarted(false);
    setTimeoutWinner(null);
    setResignedByPlayer(false);
    setManualFlip(false);
  }, [syncGameSnapshot]);

  const handleResign = useCallback(() => {
    if (!hasStartedMatch || isGameOver) return;
    resignedRef.current = true;
    botThinkingRef.current = false;
    preMovesRef.current = [];
    setPreMoves([]);
    setSelectedSquare(null);
    setPendingPromotion(null);
    setBotStatus("idle");
    setResignedByPlayer(true);
    soundRef.current?.play("game-end");
  }, [hasStartedMatch, isGameOver]);

  const handleRematch = useCallback(() => {
    handlePlayAgain();
    soundRef.current?.play("game-start");
    if (playerColorRef.current === "b") {
      setClocksStarted(true);
      requestBotMove(INITIAL_FEN);
    }
  }, [handlePlayAgain, requestBotMove]);

  const handlePreviewBot = useCallback((botId: ChessBotId) => {
    selectedBotIdRef.current = botId;
    setSelectedBotId(botId);
    setPreviewBotId(botId);
    workerRef.current?.postMessage({
      type: "preload",
      botId,
    } satisfies WorkerRequest);
  }, []);

  const startMatchWithColor = useCallback(() => {
    const resolved: Color =
      colorPreference === "random"
        ? Math.random() < 0.5
          ? "w"
          : "b"
        : colorPreference;
    playerColorRef.current = resolved;
    setPlayerColor(resolved);
    handleRematch();
    setHasStartedMatch(true);
  }, [colorPreference, handleRematch]);

  const handleStartMatch = useCallback(() => {
    if (!previewBotId) return;
    selectedBotIdRef.current = previewBotId;
    setSelectedBotId(previewBotId);
    if (!username) {
      setUsernamePromptMode("start");
      setUsernameDraft("");
      setUsernameError(null);
      setShowUsernamePrompt(true);
      return;
    }
    startMatchWithColor();
  }, [previewBotId, startMatchWithColor, username]);

  const handleOpenEditUsername = useCallback(() => {
    setUsernamePromptMode("edit");
    setUsernameDraft(username ?? "");
    setUsernameError(null);
    setShowUsernamePrompt(true);
  }, [username]);

  const handleConfirmUsername = useCallback(
    (e: React.FormEvent) => {
      e.preventDefault();
      const trimmed = usernameDraft.trim();
      if (!USERNAME_REGEX.test(trimmed)) {
        setUsernameError(
          "Use 6–20 characters: letters, numbers, and underscores only."
        );
        return;
      }
      try {
        localStorage.setItem("chess_username", trimmed);
      } catch {
        // ignore storage errors
      }
      usernameRef.current = trimmed;
      setUsername(trimmed);
      setUsernameError(null);
      setShowUsernamePrompt(false);
      if (usernamePromptMode === "start") {
        startMatchWithColor();
      }
    },
    [startMatchWithColor, usernameDraft, usernamePromptMode]
  );

  const handleSwitchBot = useCallback(() => {
    handlePlayAgain();
    setHasStartedMatch(false);
    setPreviewBotId(selectedBotIdRef.current);
  }, [handlePlayAgain]);

  const handleToggleMute = () => {
    setMuted((prev) => {
      const next = !prev;
      soundRef.current?.setMuted(next);
      return next;
    });
  };

  const handleToggleFastMode = useCallback(() => {
    setFastMode((prev) => {
      const next = !prev;
      fastModeRef.current = next;
      return next;
    });
  }, []);

  const jumpToStart = useCallback(() => {
    if (historyEntries.length === 0) return;
    setIsReplaying(false);
    setSelectedSquare(null);
    setViewPly(0);
  }, [historyEntries.length]);

  const stepBack = useCallback(() => {
    if (historyEntries.length === 0) return;
    setIsReplaying(false);
    setSelectedSquare(null);
    setViewPly((prev) => {
      const current = prev === null ? historyEntries.length : prev;
      return Math.max(0, current - 1);
    });
  }, [historyEntries.length]);

  const stepForward = useCallback(() => {
    if (historyEntries.length === 0) return;
    setIsReplaying(false);
    setViewPly((prev) => {
      if (prev === null) return null;
      const next = prev + 1;
      return next >= historyEntries.length ? null : next;
    });
  }, [historyEntries.length]);

  const jumpToLive = useCallback(() => {
    setIsReplaying(false);
    setViewPly(null);
  }, []);

  const toggleReplay = useCallback(() => {
    if (historyEntries.length === 0) return;
    if (isReplaying) {
      setIsReplaying(false);
      return;
    }
    setSelectedSquare(null);
    setViewPly((prev) => {
      if (prev === null || prev >= historyEntries.length) {
        return 0;
      }
      return prev;
    });
    setIsReplaying(true);
  }, [historyEntries.length, isReplaying]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (showUsernamePrompt) return;
      if (e.key === "ArrowLeft") {
        stepBack();
      } else if (e.key === "ArrowRight") {
        stepForward();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [showUsernamePrompt, stepBack, stepForward]);

  const whiteClockActive =
    clocksStarted && !isGameOver && liveChess.turn() === "w";
  const blackClockActive =
    clocksStarted && !isGameOver && liveChess.turn() === "b";

  const botClockActive =
    playerColor === "w" ? blackClockActive : whiteClockActive;
  const botClockMs = playerColor === "w" ? blackTimeMs : whiteTimeMs;
  const humanClockActive =
    playerColor === "w" ? whiteClockActive : blackClockActive;
  const humanClockMs = playerColor === "w" ? whiteTimeMs : blackTimeMs;

  const previewProfile = getChessBotProfile(previewBotId);

  const playbackStrip = (
    <div className="grid grid-cols-6 divide-x divide-white/[0.06] border-y border-white/[0.07] bg-[#19191f]">
      <button
        type="button"
        onClick={() => setManualFlip((prev) => !prev)}
        aria-label="Flip board"
        title="Flip board"
        className="flex h-10 items-center justify-center text-zinc-400 transition-colors hover:bg-white/[0.05] hover:text-white"
      >
        <ArrowUpDown className="h-4 w-4" />
      </button>
      <button
        type="button"
        onClick={jumpToStart}
        disabled={historyEntries.length === 0 || currentHighlightedPly === 0}
        aria-label="Jump to start position"
        title="First move"
        className="flex h-10 items-center justify-center text-zinc-300 transition-colors hover:bg-white/[0.05] hover:text-white disabled:cursor-not-allowed disabled:opacity-35"
      >
        <ChevronsLeft className="h-4 w-4" />
      </button>
      <button
        type="button"
        onClick={stepBack}
        disabled={historyEntries.length === 0 || currentHighlightedPly === 0}
        aria-label="Previous move"
        title="Previous move"
        className="flex h-10 items-center justify-center text-zinc-300 transition-colors hover:bg-white/[0.05] hover:text-white disabled:cursor-not-allowed disabled:opacity-35"
      >
        <ChevronLeft className="h-4 w-4" />
      </button>
      <button
        type="button"
        onClick={toggleReplay}
        disabled={historyEntries.length === 0}
        aria-label={isReplaying ? "Pause replay" : "Play move replay"}
        title={isReplaying ? "Pause replay" : "Auto-replay"}
        className="flex h-10 items-center justify-center text-zinc-200 transition-colors hover:bg-white/[0.05] hover:text-white disabled:cursor-not-allowed disabled:opacity-35"
      >
        {isReplaying ? (
          <Pause className="h-4 w-4" />
        ) : (
          <Play className="h-4 w-4" />
        )}
      </button>
      <button
        type="button"
        onClick={stepForward}
        disabled={isViewingLive}
        aria-label="Next move"
        title="Next move"
        className="flex h-10 items-center justify-center text-zinc-300 transition-colors hover:bg-white/[0.05] hover:text-white disabled:cursor-not-allowed disabled:opacity-35"
      >
        <ChevronRight className="h-4 w-4" />
      </button>
      <button
        type="button"
        onClick={jumpToLive}
        disabled={isViewingLive}
        aria-label="Jump to latest live position"
        title="Latest move"
        className="flex h-10 items-center justify-center text-zinc-300 transition-colors hover:bg-white/[0.05] hover:text-white disabled:cursor-not-allowed disabled:opacity-35"
      >
        <ChevronsRight className="h-4 w-4" />
      </button>
    </div>
  );

  const moveListContent = (
    <>
      {moveRows.length === 0 ? (
        <p className="py-8 text-center text-xs text-zinc-500">
          Make your first move on the board to start.
        </p>
      ) : (
        <div className="space-y-0.5">
          {moveRows.map((row) => (
            <div
              key={row.moveNumber}
              className="font-mono-ui grid grid-cols-[2.5rem_1fr_1fr] items-center gap-x-1 rounded-md px-2 py-1 text-[13px] odd:bg-white/[0.025]"
            >
              <span className="text-xs text-zinc-500">{row.moveNumber}</span>
              <button
                type="button"
                onClick={() => {
                  setIsReplaying(false);
                  setViewPly(row.white.ply);
                }}
                className={`rounded px-2 py-0.5 text-left transition-colors ${
                  currentHighlightedPly === row.white.ply
                    ? "bg-white/[0.14] font-semibold text-white"
                    : "text-zinc-200 hover:bg-white/[0.06]"
                }`}
              >
                {row.white.san}
                {row.white.gift && " 🎁"}
              </button>
              {row.black ? (
                <button
                  type="button"
                  onClick={() => {
                    if (!row.black) return;
                    setIsReplaying(false);
                    setViewPly(row.black.ply);
                  }}
                  className={`rounded px-2 py-0.5 text-left transition-colors ${
                    currentHighlightedPly === row.black.ply
                      ? "bg-white/[0.14] font-semibold text-white"
                      : "text-zinc-300 hover:bg-white/[0.06]"
                  }`}
                >
                  {row.black.san}
                  {row.black.gift && " 🎁"}
                </button>
              ) : (
                <span />
              )}
            </div>
          ))}
        </div>
      )}
    </>
  );

  const inlineStatePills = !isViewingLive ? (
    <div className="flex flex-wrap items-center gap-1.5 px-3 pb-2">
      <button
        type="button"
        onClick={jumpToLive}
        className="font-mono-ui rounded-md border border-white/15 bg-white/[0.06] px-2 py-0.5 text-[10px] text-zinc-200 transition-colors hover:bg-white/[0.12]"
      >
        Return to Live
      </button>
    </div>
  ) : null;

  const actionRowNode = gameOverMessage ? (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.07] bg-[#18181f] px-3.5 py-2.5">
      <div className="min-w-0">
        <p className="truncate text-xs font-semibold text-white">
          {gameOverMessage}
        </p>
        <p className="font-mono-ui text-[10px] text-zinc-400">
          {historyEntries.length} half-moves played
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          onClick={handleRematch}
          className="inline-flex items-center gap-1 rounded-lg bg-white px-2.5 py-1.5 text-[11px] font-semibold text-black transition-colors hover:bg-zinc-200"
        >
          <RotateCcw className="h-3 w-3" />
          <span>Play again</span>
        </button>
        <button
          type="button"
          onClick={handleSwitchBot}
          className="rounded-lg border border-white/15 bg-[#222229] px-2.5 py-1.5 text-[11px] font-medium text-zinc-200 transition-colors hover:border-white/30 hover:text-white"
        >
          Switch Bot
        </button>
      </div>
    </div>
  ) : (
    <div className="flex flex-wrap items-center justify-center gap-2 border-t border-white/[0.07] px-3 py-2.5">
      <FastModeLightningButton
        fastMode={fastMode}
        onToggle={handleToggleFastMode}
      />
      <button
        type="button"
        onClick={handleSwitchBot}
        className="rounded-lg border border-white/[0.1] bg-[#1c1c23] px-2.5 py-1.5 text-[11px] font-medium text-zinc-300 transition-colors hover:border-white/25 hover:text-white"
      >
        Switch Bot
      </button>
      <button
        type="button"
        onClick={handleResign}
        disabled={historyEntries.length === 0}
        title="Resign game"
        aria-label="Resign game"
        className="inline-flex items-center gap-1 rounded-lg border border-white/[0.1] bg-[#1c1c23] px-2.5 py-1.5 text-[11px] font-medium text-zinc-300 transition-colors hover:border-rose-400/40 hover:bg-rose-500/15 hover:text-rose-200 disabled:cursor-not-allowed disabled:opacity-40"
      >
        <Flag className="h-3 w-3" />
        <span>Resign</span>
      </button>
      <button
        type="button"
        onClick={handleRematch}
        disabled={historyEntries.length === 0}
        title="New game"
        aria-label="New game"
        className="inline-flex items-center gap-1 rounded-lg border border-white/[0.1] bg-[#1c1c23] px-2.5 py-1.5 text-[11px] font-medium text-zinc-300 transition-colors hover:border-white/25 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
      >
        <RotateCcw className="h-3 w-3" />
        <span>Reset</span>
      </button>
    </div>
  );

  const botClockBoxClass = (sizeClass: string) =>
    `font-mono-ui rounded-xl border font-semibold tabular-nums tracking-tight transition-colors ${sizeClass} ${
      botClockActive && botClockMs <= 10_000
        ? "animate-pulse border-red-500/50 bg-red-950/70 text-red-300"
        : botClockActive
          ? "border-white/20 bg-[#21212a] text-white shadow-inner"
          : "border-white/[0.08] bg-[#101014] text-zinc-300"
    }`;

  const humanClockBoxClass = (sizeClass: string) =>
    `font-mono-ui rounded-xl border font-semibold tabular-nums tracking-tight transition-colors ${sizeClass} ${
      humanClockActive && humanClockMs <= 10_000
        ? "animate-pulse border-red-500/50 bg-red-950/70 text-red-300"
        : humanClockActive
          ? "border-white/20 bg-[#21212a] text-white shadow-inner"
          : "border-white/[0.08] bg-[#101014] text-zinc-300"
    }`;

  return (
    <div className="flex min-h-screen flex-col">
      {/* Top Navigation Bar */}
      <header className="sticky top-0 z-30 border-b border-white/[0.08] bg-[#0e0e11]/90 backdrop-blur-md">
        <div className="flex h-12 w-full items-center justify-between px-4 sm:px-5">
          <div className="flex items-center gap-3">
            {portfolioUrl && (
              <a
                href={portfolioUrl}
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.08] bg-[#18181d] px-2.5 py-1.5 text-xs font-medium text-zinc-300 transition-colors hover:border-white/20 hover:text-white"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">Portfolio</span>
              </a>
            )}
            <div className="flex items-baseline gap-2.5">
              <h1 className="font-display text-sm font-bold tracking-tight text-white sm:text-base">
                Chess Bot Arena
              </h1>
              <span className="font-mono-ui hidden text-[11px] text-zinc-500 sm:inline">
                In-Browser ONNX Neural Bots
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {!hasStartedMatch && (
              <div className="flex h-8 w-8 items-center justify-center rounded-lg border border-white/[0.08] bg-[#18181d]">
                <FastModeLightningButton
                  fastMode={fastMode}
                  onToggle={handleToggleFastMode}
                />
              </div>
            )}
            <button
              type="button"
              onClick={handleToggleMute}
              aria-label={muted ? "Unmute chess sounds" : "Mute chess sounds"}
              title={muted ? "Unmute sounds" : "Mute sounds"}
              className="flex h-8 w-8 items-center justify-center rounded-lg border border-white/[0.08] bg-[#18181d] text-zinc-400 transition-colors hover:border-white/20 hover:text-white"
            >
              {muted ? (
                <VolumeX className="h-3.5 w-3.5" />
              ) : (
                <Volume2 className="h-3.5 w-3.5" />
              )}
            </button>
          </div>
        </div>
      </header>

      {!hasStartedMatch ? (
        /* STAGE 1: Full-Page Opponent Catalog */
        <main className="mx-auto flex w-full max-w-[1440px] flex-1 flex-col items-center justify-center px-4 py-8 sm:px-6 sm:py-12">
          <p className="font-mono-ui mb-7 text-xs tracking-[0.22em] text-zinc-400 uppercase sm:mb-9">
            Choose Your Opponent
          </p>

          <div className="grid w-full grid-cols-1 gap-5 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-6">
            {CHESS_BOT_PROFILES.map((profile) => {
              const isPicked = previewBotId === profile.id;
              const accentStyle = BOT_ACCENT_STYLES[profile.accent];
              const { wins, draws, losses } =
                botRecords[profile.id] ?? profile.record;
              const total = Math.max(1, wins + draws + losses);
              const winPct = (wins / total) * 100;
              const drawPct = (draws / total) * 100;
              const lossPct = (losses / total) * 100;

              return (
                <button
                  key={profile.id}
                  type="button"
                  onClick={() => handlePreviewBot(profile.id)}
                  aria-pressed={isPicked}
                  className={`group flex flex-col items-center rounded-2xl border p-6 text-center transition-all duration-200 ${
                    isPicked
                      ? accentStyle.selectedCard
                      : "border-white/[0.08] bg-[#141418]/95 hover:border-white/20 hover:bg-[#19191f]"
                  }`}
                >
                  <img
                    src={profile.avatarUrl}
                    alt={profile.displayName}
                    className="h-28 w-28 rounded-2xl border border-white/10 bg-zinc-900 object-cover shadow-lg transition-transform duration-300 group-hover:scale-[1.03]"
                  />

                  <p className="mt-5 text-base font-semibold text-white">
                    {profile.name}{" "}
                    <span className="font-mono-ui text-sm font-normal text-zinc-400">
                      ({profile.rating})
                    </span>
                  </p>

                  <span
                    className={`font-mono-ui mt-2 rounded-md px-2.5 py-0.5 text-[13px] font-semibold ${accentStyle.pill}`}
                  >
                    {profile.tagline}
                  </span>

                  <p className="mt-3.5 text-xs leading-relaxed text-zinc-400">
                    {profile.description}
                  </p>

                  <div className="mt-auto flex w-full flex-col gap-1.5 pt-5">
                    <div className="font-mono-ui grid w-full grid-cols-[1fr_auto_1fr_auto_1fr] text-center text-[11px] tabular-nums">
                      <span className="text-emerald-400">W {wins}</span>
                      <span className="text-zinc-600">/</span>
                      <span className="text-zinc-400">D {draws}</span>
                      <span className="text-zinc-600">/</span>
                      <span className="text-rose-400">L {losses}</span>
                    </div>
                    <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-white/10">
                      <div
                        className="h-full bg-emerald-400 transition-[width] duration-300"
                        style={{ width: `${winPct}%` }}
                      />
                      <div
                        className="h-full bg-zinc-400 transition-[width] duration-300"
                        style={{ width: `${drawPct}%` }}
                      />
                      <div
                        className="h-full bg-rose-400 transition-[width] duration-300"
                        style={{ width: `${lossPct}%` }}
                      />
                    </div>
                  </div>
                </button>
              );
            })}
          </div>

          <div className="mt-8 flex w-full max-w-sm flex-col items-center gap-4">
            <div className="flex items-center gap-3">
              <span className="font-mono-ui text-xs text-zinc-400">
                Play as
              </span>
              <div className="grid grid-cols-3 gap-1 rounded-lg border border-white/[0.08] bg-[#141418] p-1">
                {(
                  [
                    { id: "w", label: "White" },
                    { id: "b", label: "Black" },
                    { id: "random", label: "Random" },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setColorPreference(opt.id)}
                    className={`rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors ${
                      colorPreference === opt.id
                        ? "bg-white text-black"
                        : "text-zinc-400 hover:text-white"
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <button
              type="button"
              onClick={handleStartMatch}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-white px-6 py-3 text-sm font-semibold text-black shadow-lg transition-colors hover:bg-zinc-200"
            >
              <Play className="h-3.5 w-3.5 fill-current" />
              <span>Play vs {previewProfile.displayName}</span>
            </button>
          </div>
        </main>
      ) : (
        /* STAGE 2: Lichess-Inspired Active Match */
        <main className="mx-auto flex w-full max-w-[1440px] flex-1 flex-col justify-center px-3 py-3 sm:px-6 md:py-4">
          <div className="flex w-full flex-col items-center justify-center gap-3 md:flex-row md:items-center md:gap-6 lg:gap-8">
            {/* Mobile Compact Bot Bar (< md) */}
            <div className="flex w-full items-center justify-between rounded-xl border border-white/[0.08] bg-[#141418]/95 px-3 py-2 md:hidden">
              <div className="flex min-w-0 items-center gap-2.5">
                <div className="relative h-10 w-10 shrink-0 rounded-lg border border-white/15 bg-[#1f1f26]">
                  <div className="pointer-events-none absolute inset-x-0 bottom-0 flex h-[48px] items-end justify-center overflow-hidden rounded-b-[7px]">
                    <img
                      src={activeProfile.cutoutAvatarUrl}
                      alt={activeProfile.name}
                      className="h-[46px] w-[46px] max-w-none object-contain object-bottom"
                    />
                  </div>
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span
                      className={`h-2 w-2 shrink-0 rounded-full ${
                        botStatus === "loading" || botStatus === "thinking"
                          ? "animate-pulse bg-emerald-400"
                          : "bg-zinc-500"
                      }`}
                    />
                    <span className="truncate text-sm font-semibold text-white">
                      {activeProfile.name}
                    </span>
                    <span className="font-mono-ui text-xs text-zinc-400">
                      {activeProfile.rating}
                    </span>
                  </div>
                  <p
                    className={`font-mono-ui text-[10px] text-zinc-400 ${
                      botStatus === "loading" || botStatus === "thinking" ? "" : "invisible"
                    }`}
                  >
                    {botStatus === "loading" ? "loading..." : "thinking..."}
                  </p>
                </div>
              </div>
              <div className={botClockBoxClass("px-3 py-1 text-base")}>
                {formatClock(botClockMs)}
              </div>
            </div>

            {/* Center-Left Board Stage: Equal-Height Eval Bar + Maximized Chessboard */}
            <div className="flex w-full items-stretch justify-center gap-2 sm:gap-3 md:w-auto md:shrink-0">
              <div
                aria-label={`Position evaluation ${evalText}`}
                className="relative flex w-5 shrink-0 flex-col justify-end overflow-hidden rounded-lg border border-white/[0.1] bg-[#1b1b20] shadow-inner sm:w-6 md:w-6"
              >
                <div
                  style={{ height: `${evalWhitePercent}%` }}
                  className="w-full bg-[#e4e4e7] transition-[height] duration-500 ease-out"
                />
                {evalWhitePercent >= 50 ? (
                  <span className="font-mono-ui pointer-events-none absolute inset-x-0 bottom-1.5 text-center text-[8px] font-bold tracking-tight text-zinc-900 sm:text-[10px]">
                    {evalText}
                  </span>
                ) : (
                  <span className="font-mono-ui pointer-events-none absolute inset-x-0 top-1.5 text-center text-[8px] font-bold tracking-tight text-zinc-200 sm:text-[10px]">
                    {evalText}
                  </span>
                )}
              </div>

              <div
                ref={boardRef}
                onPointerDownCapture={handleArrowPointerDown}
                onPointerUp={handleArrowPointerUp}
                onContextMenu={(e) => {
                  e.preventDefault();
                  clearQueuedPremoves();
                }}
                className="relative aspect-square w-full min-w-0 flex-1 select-none overflow-hidden rounded-xl border border-white/[0.12] bg-[#1b1f26] shadow-2xl md:w-[min(calc(100vh-8.5rem),730px,calc(100vw-440px))] md:flex-none"
              >
                <img
                  src="/chess/board/glass.webp"
                  alt=""
                  draggable={false}
                  className="pointer-events-none absolute inset-0 h-full w-full select-none object-cover"
                />

                {/* Right-click arrows (behind pieces) */}
                <svg
                  viewBox="0 0 8 8"
                  className="pointer-events-none absolute inset-0 z-[5] h-full w-full"
                >
                  {arrows.map(({ from, to }) => {
                    const center = (sq: Square) => {
                      const col = FILES.join("").indexOf(sq[0]);
                      const row = RANKS.join("").indexOf(sq[1]);
                      return {
                        x: (isBoardFlipped ? 7 - col : col) + 0.5,
                        y: (isBoardFlipped ? 7 - row : row) + 0.5,
                      };
                    };
                    const a = center(from);
                    const b = center(to);
                    const length = Math.hypot(b.x - a.x, b.y - a.y);
                    const angle =
                      (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI;
                    return (
                      <path
                        key={`${from}${to}`}
                        d={`M0.15 -0.09H${length - 0.45}V-0.26L${length} 0L${length - 0.45} 0.26V0.09H0.15Z`}
                        transform={`translate(${a.x} ${a.y}) rotate(${angle})`}
                        fill="white"
                        opacity={0.45}
                      />
                    );
                  })}
                </svg>

                {santaGift && isViewingLive && (
                  <SantaGiftOverlay {...santaGift} flipped={isBoardFlipped} />
                )}

                <div className="relative z-10 grid h-full w-full grid-cols-8 grid-rows-8">
                  {(isBoardFlipped ? [...RANKS].reverse() : RANKS).map(
                    (rank, rIdx) =>
                      (isBoardFlipped ? [...FILES].reverse() : FILES).map(
                        (file, fIdx) => {
                          const sq = `${file}${rank}` as Square;
                          const piece = displayedBoardMap.get(sq);
                          const isSelected =
                            isViewingLive && selectedSquare === sq;
                          const isLastMove =
                            activeEntry?.from === sq || activeEntry?.to === sq;
                          const isCheckedKing = checkedKingSquare === sq;
                          const isPremoveSquare =
                            premoveHighlightedSquares.has(sq);
                          const isTarget = targetSquares.has(sq);
                          const isDraggedOrigin = Boolean(
                            activeDrag && activeDrag.from === sq
                          );
                          const isPremoveMode =
                            isViewingLive &&
                            !isGameOver &&
                            liveChess.turn() !== playerColor;

                          let overlayClass = "";
                          if (isLastMove) {
                            overlayClass = "bg-amber-300/25";
                          }
                          if (isSelected) {
                            overlayClass = "bg-sky-400/30";
                          }
                          if (isPremoveSquare) {
                            overlayClass =
                              "bg-rose-500/45 ring-2 ring-inset ring-rose-300/65";
                          }
                          if (isCheckedKing) {
                            overlayClass =
                              "bg-red-600/70 ring-2 ring-inset ring-red-400";
                          }

                          return (
                            <button
                              key={sq}
                              type="button"
                              onClick={() => handleSquareClick(sq)}
                              aria-label={`Square ${sq}`}
                              className={`relative flex items-center justify-center transition-colors ${overlayClass}`}
                            >
                              {fIdx === 0 && (
                                <span className="font-mono-ui pointer-events-none absolute top-0.5 left-1 text-[9px] font-medium text-zinc-200/75 drop-shadow-[0_1px_2px_rgba(0,0,0,0.8)] sm:text-[10px]">
                                  {rank}
                                </span>
                              )}
                              {rIdx === 7 && (
                                <span className="font-mono-ui pointer-events-none absolute right-1 bottom-0.5 text-[9px] font-medium text-zinc-200/75 drop-shadow-[0_1px_2px_rgba(0,0,0,0.8)] sm:text-[10px]">
                                  {file}
                                </span>
                              )}

                              {piece && !isDraggedOrigin && (
                                <div
                                  onPointerDown={(e) =>
                                    handlePiecePointerDown(e, sq, piece)
                                  }
                                  className={`flex h-full w-full items-center justify-center ${
                                    isViewingLive &&
                                    !isGameOver &&
                                    piece.color === playerColor
                                      ? "touch-none cursor-grab active:cursor-grabbing"
                                      : "cursor-default"
                                  }`}
                                >
                                  <ChessPieceIcon
                                    type={piece.type}
                                    color={piece.color}
                                  />
                                </div>
                              )}

                              {isTarget && !piece && (
                                <span
                                  className={`pointer-events-none h-[22%] w-[22%] rounded-full ${
                                    isPremoveMode
                                      ? "bg-rose-400/65"
                                      : "bg-white/35"
                                  }`}
                                />
                              )}
                              {isTarget && piece && (
                                <span
                                  className={`pointer-events-none absolute inset-[5%] rounded-full border-[4px] sm:border-[5px] ${
                                    isPremoveMode
                                      ? "border-rose-300/70"
                                      : "border-white/40"
                                  }`}
                                />
                              )}
                            </button>
                          );
                        }
                      )
                  )}
                </div>

                {/* Pawn Promotion Picker Overlay */}
                {pendingPromotion && (
                  <div className="absolute inset-0 z-20 flex items-center justify-center bg-black/75 backdrop-blur-sm">
                    <div className="rounded-2xl border border-white/15 bg-[#16161a] p-4 text-center shadow-2xl">
                      <p className="font-mono-ui mb-3 text-xs tracking-wider text-zinc-300">
                        {pendingPromotion.isPremove
                          ? "PREMOVE PROMOTION"
                          : "PROMOTE PAWN"}
                      </p>
                      <div className="flex items-center gap-2">
                        {PROMOTION_PIECES.map((promo) => (
                          <button
                            key={promo}
                            type="button"
                            onClick={() => handlePromotionChoice(promo)}
                            aria-label={`Promote to ${promo}`}
                            className="flex h-14 w-14 items-center justify-center rounded-xl border border-white/10 bg-[#222228] transition-colors hover:border-white/30 hover:bg-[#2d2d35] sm:h-16 sm:w-16"
                          >
                            <ChessPieceIcon type={promo} color={playerColor} />
                          </button>
                        ))}
                      </div>
                      <button
                        type="button"
                        onClick={() => setPendingPromotion(null)}
                        className="font-mono-ui mt-3 text-[11px] text-zinc-400 hover:text-zinc-200"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Mobile Compact Player Bar (< md) */}
            <div className="flex w-full items-center justify-between rounded-xl border border-white/[0.08] bg-[#141418]/95 px-3 py-2 md:hidden">
              <div className="flex min-w-0 items-center gap-2.5">
                <span className="h-2.5 w-2.5 shrink-0 rounded-full bg-emerald-400" />
                <button
                  type="button"
                  onClick={handleOpenEditUsername}
                  title="Edit username"
                  className="truncate text-sm font-semibold text-white transition-colors hover:text-zinc-300"
                >
                  {username ?? "You"}
                </button>
                {botError && (
                  <span
                    title={botError}
                    className="max-w-[100px] truncate text-[10px] text-red-400"
                  >
                    {botError}
                  </span>
                )}
              </div>
              <div className={humanClockBoxClass("px-3 py-1 text-base")}>
                {formatClock(humanClockMs)}
              </div>
            </div>

            {/* Mobile Moves & Controls Card (< md) */}
            <div className="flex w-full flex-col overflow-hidden rounded-2xl border border-white/[0.1] bg-[#141418]/95 shadow-xl md:hidden">
              {playbackStrip}
              <div ref={mobileMovesRef} className="h-32 overflow-y-auto overscroll-contain px-2 py-2">
                {moveListContent}
              </div>
              {inlineStatePills}
              {actionRowNode}
            </div>

            {/* Desktop Lichess-Style Right Panel (md+) */}
            <aside className="relative mt-6 hidden w-[310px] shrink-0 overflow-visible rounded-2xl border border-white/[0.1] bg-[#141418]/95 shadow-2xl md:flex md:flex-col lg:w-[338px]">
              {/* Top: Bot Clock Box + Layered Pop-out Cutout Portrait */}
              <div className="flex items-end justify-between gap-3 px-4 pt-4 pb-2.5">
                <div className={botClockBoxClass("px-3.5 py-2 text-2xl lg:text-[2rem] leading-none")}>
                  {formatClock(botClockMs)}
                </div>

                {/* Dark gray rounded border frame with transparent Hershey cutout rising above it */}
                <div className="relative -mt-9 h-[78px] w-[88px] shrink-0 rounded-xl border border-white/15 bg-[#1f1f26] shadow-inner">
                  <div className="pointer-events-none absolute inset-x-0 bottom-0 flex h-[110px] items-end justify-center overflow-hidden rounded-b-[11px]">
                    <img
                      src={activeProfile.cutoutAvatarUrl}
                      alt={activeProfile.name}
                      className="h-[106px] w-[106px] max-w-none object-contain object-bottom drop-shadow-[0_6px_12px_rgba(0,0,0,0.45)]"
                    />
                  </div>
                </div>
              </div>

              {/* Bot Name + Blended Rating */}
              <div className="flex items-center justify-between gap-2 px-4 pb-3">
                <div className="flex min-w-0 items-center gap-2">
                  <span
                    className={`h-2 w-2 shrink-0 rounded-full ${
                      botStatus === "loading" || botStatus === "thinking"
                        ? "animate-pulse bg-emerald-400"
                        : "bg-zinc-500"
                    }`}
                  />
                  <span className="truncate text-sm font-semibold text-white">
                    {activeProfile.name}
                  </span>
                  {(botStatus === "loading" || botStatus === "thinking") && (
                    <span className="font-mono-ui shrink-0 text-[10px] text-zinc-400">
                      · {botStatus === "loading" ? "loading" : "thinking"}
                    </span>
                  )}
                </div>
                <span className="font-mono-ui shrink-0 text-sm text-zinc-400 tabular-nums">
                  {activeProfile.rating}
                </span>
              </div>

              {/* 6-Button Playback Strip */}
              {playbackStrip}

              {/* Clean Move List */}
              <div ref={desktopMovesRef} className="h-[176px] overflow-y-auto px-2 py-1.5 lg:h-[200px]">
                {moveListContent}
              </div>
              {inlineStatePills}

              {/* Match Actions / Game Over Footer */}
              {actionRowNode}

              {/* Bottom: Player Username (no rating) + Player Clock Box */}
              <div className="space-y-2.5 border-t border-white/[0.07] px-4 py-3.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="h-2.5 w-2.5 shrink-0 rounded-full bg-emerald-400" />
                    <button
                      type="button"
                      onClick={handleOpenEditUsername}
                      title="Click to edit username"
                      className="truncate text-sm font-semibold text-white transition-colors hover:text-zinc-300"
                    >
                      {username ?? "You"}
                    </button>
                  </div>
                  {botError && (
                    <span
                      title={botError}
                      className="max-w-[140px] truncate text-[11px] text-red-400"
                    >
                      {botError}
                    </span>
                  )}
                </div>

                <div className="flex items-center">
                  <div className={humanClockBoxClass("px-3.5 py-2 text-2xl lg:text-[2rem] leading-none")}>
                    {formatClock(humanClockMs)}
                  </div>
                </div>
              </div>
            </aside>
          </div>
        </main>
      )}

      {/* Username Prompt / Edit Dialog */}
      {showUsernamePrompt && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{
            backgroundColor: "rgba(0, 0, 0, 0.75)",
            backdropFilter: "blur(6px)",
          }}
        >
          <form
            onSubmit={handleConfirmUsername}
            className="w-full max-w-sm rounded-2xl border border-white/15 bg-[#141418] p-5 shadow-2xl"
          >
            <p className="font-mono-ui text-xs font-semibold tracking-wider text-white uppercase">
              {usernamePromptMode === "edit"
                ? "UPDATE YOUR USERNAME:"
                : "BEFORE STARTING, TYPE IN YOUR USERNAME:"}
            </p>
            <div className="mt-3">
              <input
                type="text"
                value={usernameDraft}
                onChange={(e) => {
                  setUsernameDraft(e.target.value);
                  if (usernameError) setUsernameError(null);
                }}
                placeholder="USERNAME"
                maxLength={20}
                autoFocus
                className="w-full rounded-none border border-white/15 bg-[#1a1a20] px-3 py-2 text-sm text-white placeholder:text-zinc-500 focus:border-white/40 focus:outline-none"
              />
              <div className="mt-1.5 flex items-center justify-between text-[10px] uppercase tracking-wider">
                <span
                  className={usernameError ? "text-rose-400" : "text-zinc-500"}
                >
                  {usernameError
                    ? usernameError.toUpperCase()
                    : "6–20 CHARS, LETTERS, NUMBERS & _"}
                </span>
                <span className="font-mono-ui text-zinc-500">
                  MAX 20 CHARACTERS
                </span>
              </div>
            </div>
            <button
              type="submit"
              className="font-mono-ui mt-4 w-full rounded-xl bg-white py-2.5 text-xs font-semibold tracking-wider text-black uppercase transition-colors hover:bg-zinc-200"
            >
              {usernamePromptMode === "edit" ? "SAVE USERNAME" : "START GAME"}
            </button>
            <button
              type="button"
              onClick={() => setShowUsernamePrompt(false)}
              className="font-mono-ui mt-2 w-full rounded-xl py-2 text-[11px] font-medium tracking-wider text-zinc-400 uppercase transition-colors hover:text-white"
            >
              CANCEL
            </button>
          </form>
        </div>
      )}

      {/* Floating Dragged Piece */}
      {activeDrag && (
        <div
          ref={dragGhostRef}
          style={{
            left: 0,
            top: 0,
            width: activeDrag.squareSize,
            height: activeDrag.squareSize,
            transform: `translate3d(${activeDrag.initialX}px, ${activeDrag.initialY}px, 0) translate(-50%, -50%)`,
            willChange: "transform",
          }}
          className="pointer-events-none fixed z-[110] flex items-center justify-center"
        >
          {/* The piece PNGs are translucent, so layer copies to look solid while dragged */}
          {[0, 1, 2, 3].map((layer) => (
            <ChessPieceIcon
              key={layer}
              type={activeDrag.piece.type}
              color={activeDrag.piece.color}
              className={`absolute h-[92%] w-[92%] ${
                layer === 0
                  ? "drop-shadow-[0_8px_16px_rgba(0,0,0,0.65)]"
                  : "!filter-none"
              }`}
            />
          ))}
        </div>
      )}
    </div>
  );
}