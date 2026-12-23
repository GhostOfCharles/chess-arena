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
  type ChessBotId,
  getChessBotProfile,
} from "@/lib/chess/config";
import type { WorkerRequest, WorkerResponse } from "@/lib/chess/chessWorker";
import {
  computeThinkWaitMs,
  HumanTimeManager,
  type TimingSource,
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

interface DragPieceState {
  from: Square;
  piece: { type: PieceSymbol; color: Color };
  startX: number;
  startY: number;
  clientX: number;
  clientY: number;
  active: boolean;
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

function isValidBotId(value: string | null): value is ChessBotId {
  return (
    value === "hershey-800" ||
    value === "scholar-1300" ||
    value === "trickster-1700"
  );
}

function buildPgnFromHistory(entries: MoveHistoryEntry[]): string {
  const parts: string[] = [];
  for (let i = 0; i < entries.length; i += 2) {
    const moveNum = Math.floor(i / 2) + 1;
    const white = entries[i];
    const black = entries[i + 1];
    parts.push(
      black ? `${moveNum}. ${white.san} ${black.san}` : `${moveNum}. ${white.san}`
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
  const [previewBotId, setPreviewBotId] = useState<ChessBotId | null>(
    isValidBotId(initialQueryBot) ? initialQueryBot : null
  );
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
  const [dragPiece, setDragPiece] = useState<DragPieceState | null>(null);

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
  const movesEndRef = useRef<HTMLDivElement>(null);
  const suppressNextClickRef = useRef(false);

  const workerRef = useRef<Worker | null>(null);
  const soundRef = useRef<ChessSoundPlayer | null>(null);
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
  const timeManagerRef = useRef<HumanTimeManager>(new HumanTimeManager(600, 0));

  const turnStartedAtRef = useRef(0);
  const lastClockTickRef = useRef(0);
  const whiteTimeRef = useRef(INITIAL_CLOCK_MS);
  const blackTimeRef = useRef(INITIAL_CLOCK_MS);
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
    if (dragPiece && dragPiece.active) return dragPiece.from;
    return selectedSquare;
  }, [dragPiece, isGameOver, isViewingLive, selectedSquare]);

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
      movesEndRef.current?.scrollIntoView({
        behavior: "smooth",
        block: "nearest",
      });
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

      const board = new Chess(liveFenRef.current);
      if (board.isGameOver() || timeoutWinnerRef.current || resignedRef.current)
        return;

      const turn = board.turn();
      if (turn === "w") {
        const nextMs = Math.max(0, whiteTimeRef.current - dt);
        whiteTimeRef.current = nextMs;
        setWhiteTimeMs(nextMs);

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
        const nextMs = Math.max(0, blackTimeRef.current - dt);
        blackTimeRef.current = nextMs;
        setBlackTimeMs(nextMs);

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

          const source: TimingSource = probeBoard.isCheckmate()
            ? "mate"
            : boardBeforeBot.moves().length <= 3
              ? "forced"
              : boardBeforeBot.moveNumber() <= 4
                ? "book"
                : "maia";

          const clampedVal = Math.max(-0.96, Math.min(0.96, data.value));
          const scoreText = probeBoard.isCheckmate()
            ? "M1"
            : (3 * Math.atanh(clampedVal)).toFixed(2);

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
              san: data.san,
              scoreText,
              source,
              lastOpponentTo,
            },
            oppThinkSec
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

          const queued = preMovesRef.current;
          if (
            queued.length > 0 &&
            !nextBoard.isGameOver() &&
            timeoutWinnerRef.current === null &&
            !resignedRef.current
          ) {
            const consumed = validateAndConsumePremove(nextBoard, queued);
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
              soundRef.current?.play("illegal");
            }
          }
        }, remainingDelay);
      };

      worker.addEventListener("message", onReply);
      worker.postMessage({
        type: "move",
        requestId: reqId,
        fen: boardAfterWhiteFen,
        botId: selectedBotIdRef.current,
      } satisfies WorkerRequest);
    },
    [syncPreMoves]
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

  useEffect(() => {
    if (!dragPiece) return;

    const onPointerMove = (e: PointerEvent) => {
      setDragPiece((prev) => {
        if (!prev) return null;
        const movedEnough =
          prev.active ||
          Math.hypot(e.clientX - prev.startX, e.clientY - prev.startY) > 6;
        if (movedEnough && !prev.active) {
          setSelectedSquare(prev.from);
        }
        return {
          ...prev,
          active: movedEnough,
          clientX: e.clientX,
          clientY: e.clientY,
        };
      });
    };

    const onPointerUp = (e: PointerEvent) => {
      const targetSq = getSquareFromPoint(e.clientX, e.clientY);
      const sourceSq = dragPiece.from;
      const wasActiveDrag = dragPiece.active;
      setDragPiece(null);

      if (wasActiveDrag) {
        suppressNextClickRef.current = true;
        if (targetSq && targetSq !== sourceSq) {
          const liveTurn = new Chess(liveFenRef.current).turn();
          if (liveTurn === playerColorRef.current) {
            attemptMove(sourceSq, targetSq, true);
          } else {
            attemptPremove(sourceSq, targetSq, true);
          }
        }
      }
    };

    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
    };
  }, [attemptMove, attemptPremove, dragPiece, getSquareFromPoint]);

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
    setDragPiece({
      from: sq,
      piece,
      startX: e.clientX,
      startY: e.clientY,
      clientX: e.clientX,
      clientY: e.clientY,
      active: false,
    });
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
  }, [historyEntries.length, isGameOver, syncGameSnapshot]);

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
    liveFenRef.current = INITIAL_FEN;
    historyRef.current = [];
    preMovesRef.current = [];
    whiteEvalRef.current = 0;
    timeoutWinnerRef.current = null;
    resignedRef.current = false;
    whiteTimeRef.current = INITIAL_CLOCK_MS;
    blackTimeRef.current = INITIAL_CLOCK_MS;
    timeManagerRef.current.reset(1);
    lowTimePlayedRef.current = { w: false, b: false };
    turnStartedAtRef.current = performance.now();
    lastClockTickRef.current = performance.now();

    setFen(INITIAL_FEN);
    setHistoryEntries([]);
    setViewPly(null);
    setIsReplaying(false);
    setSelectedSquare(null);
    setPreMoves([]);
    setPendingPromotion(null);
    setDragPiece(null);
    setBotError(null);
    setBotStatus("idle");
    setWhiteEval(0);
    setWhiteTimeMs(INITIAL_CLOCK_MS);
    setBlackTimeMs(INITIAL_CLOCK_MS);
    setClocksStarted(false);
    setTimeoutWinner(null);
    setResignedByPlayer(false);
    setManualFlip(false);
    soundRef.current?.play("game-start");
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
    if (!username) {
      setUsernameDraft("");
      setUsernameError(null);
      setShowUsernamePrompt(true);
      return;
    }
    startMatchWithColor();
  }, [previewBotId, startMatchWithColor, username]);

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
      startMatchWithColor();
    },
    [startMatchWithColor, usernameDraft]
  );

  const handleSwitchBot = useCallback(() => {
    handlePlayAgain();
    setHasStartedMatch(false);
    setPreviewBotId(null);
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

  const botBarNode = (
    <div className="flex items-center justify-between rounded-xl border border-white/[0.08] bg-[#16161a]/90 px-3.5 py-2.5">
      {displayedBotProfile ? (
        <div className="flex items-center gap-3">
          <img
            src={displayedBotProfile.avatarUrl}
            alt={displayedBotProfile.displayName}
            className="h-9 w-9 rounded-lg border border-white/10 bg-zinc-900 object-cover sm:h-10 sm:w-10"
          />
          <div>
            <p className="text-xs font-semibold text-white sm:text-sm">
              {displayedBotProfile.displayName}
            </p>
            <p className="font-mono-ui text-[11px] text-zinc-400">
              {playerColor === "w" ? "Playing Black" : "Playing White"}
              {botStatus === "loading"
                ? " · loading"
                : botStatus === "thinking"
                  ? " · thinking"
                  : ""}
            </p>
          </div>
        </div>
      ) : (
        <div className="flex items-center gap-3">
          <div
            aria-hidden="true"
            className="flex h-9 w-9 items-center justify-center rounded-full border border-dashed border-white/25 bg-[#111115] text-xs font-bold text-zinc-500 sm:h-10 sm:w-10"
          >
            ?
          </div>
          <div>
            <p className="text-xs font-semibold text-zinc-300 sm:text-sm">
              Choose a bot
            </p>
            <p className="font-mono-ui text-[11px] text-zinc-500">
              {playerColor === "w" ? "Playing Black" : "Playing White"}
            </p>
          </div>
        </div>
      )}

      <div
        className={`font-mono-ui rounded-md border px-2.5 py-1 text-sm font-semibold tabular-nums transition-colors ${
          botClockActive && botClockMs <= 10_000
            ? "animate-pulse border-red-500/50 bg-red-950/70 text-red-300"
            : botClockActive
              ? "border-white/25 bg-[#23232a] text-white"
              : "border-white/[0.08] bg-[#111114] text-zinc-300"
        }`}
      >
        {formatClock(botClockMs)}
      </div>
    </div>
  );

  const playerBarNode = (
    <div className="flex items-center justify-between rounded-xl border border-white/[0.08] bg-[#16161a]/90 px-3.5 py-2.5">
      <div className="flex items-center gap-3">
        <img
          src="/avatars/player.svg"
          alt={username ?? "You"}
          className="h-9 w-9 rounded-lg border border-white/10 bg-zinc-900 object-cover sm:h-10 sm:w-10"
        />
        <div>
          <p className="text-xs font-semibold text-white sm:text-sm">
            {username ?? "You"}
          </p>
          <p className="font-mono-ui text-[11px] text-zinc-400">
            {playerColor === "w" ? "Playing White" : "Playing Black"}
          </p>
        </div>
      </div>

      <div className="flex items-center gap-2">
        {botError && (
          <span
            title={botError}
            className="max-w-[140px] truncate text-[11px] text-red-400"
          >
            {botError}
          </span>
        )}
        <div
          className={`font-mono-ui rounded-md border px-2.5 py-1 text-sm font-semibold tabular-nums transition-colors ${
            humanClockActive && humanClockMs <= 10_000
              ? "animate-pulse border-red-500/50 bg-red-950/70 text-red-300"
              : humanClockActive
                ? "border-white/25 bg-[#23232a] text-white"
                : "border-white/[0.08] bg-[#111114] text-zinc-300"
          }`}
        >
          {formatClock(humanClockMs)}
        </div>
      </div>
    </div>
  );

  return (
    <div className="flex min-h-screen flex-col">
      {/* Top Navigation Bar */}
      <header className="sticky top-0 z-30 border-b border-white/[0.08] bg-[#0e0e11]/90 backdrop-blur-md">
        <div className="mx-auto flex h-14 max-w-[1280px] items-center justify-between px-4 sm:px-6">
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
            <button
              type="button"
              onClick={() => setManualFlip((prev) => !prev)}
              aria-label="Flip board"
              title="Flip board"
              className="flex h-8 w-8 items-center justify-center rounded-lg border border-white/[0.08] bg-[#18181d] text-zinc-400 transition-colors hover:border-white/20 hover:text-white"
            >
              <ArrowUpDown className="h-3.5 w-3.5" />
            </button>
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

      {/* Main Chess.com-style Workspace */}
      <main className="mx-auto flex w-full max-w-[1280px] flex-1 flex-col justify-center px-3 py-4 sm:px-6 sm:py-6">
        <div className="flex w-full flex-col gap-5 md:flex-row md:items-stretch lg:gap-7">
          {/* Left Column: Eval Bar + Opponent + Glass Chessboard + Player */}
          <div className="flex shrink-0 items-stretch justify-center gap-2.5 sm:gap-3.5">
            {/* Vertical Eval Bar */}
            <div
              aria-label={`Position evaluation ${evalText}`}
              className="relative flex w-6 shrink-0 flex-col justify-end overflow-hidden rounded-lg border border-white/[0.1] bg-[#1b1b20] shadow-inner sm:w-8"
            >
              <div
                style={{ height: `${evalWhitePercent}%` }}
                className="w-full bg-[#e4e4e7] transition-[height] duration-500 ease-out"
              />

              {evalWhitePercent >= 50 ? (
                <span className="font-mono-ui pointer-events-none absolute inset-x-0 bottom-1.5 text-center text-[9px] font-bold tracking-tight text-zinc-900 sm:text-[11px]">
                  {evalText}
                </span>
              ) : (
                <span className="font-mono-ui pointer-events-none absolute inset-x-0 top-1.5 text-center text-[9px] font-bold tracking-tight text-zinc-200 sm:text-[11px]">
                  {evalText}
                </span>
              )}
            </div>

            {/* Board Column */}
            <div className="flex min-w-0 flex-1 flex-col justify-between gap-2.5 sm:max-w-[560px] md:w-[min(70vh,620px)] md:max-w-none lg:w-[min(74vh,660px)]">
              {manualFlip ? playerBarNode : botBarNode}

              {/* 8x8 Chessboard over glass.webp */}
              <div
                ref={boardRef}
                onContextMenu={(e) => {
                  e.preventDefault();
                  clearQueuedPremoves();
                }}
                className="relative aspect-square w-full select-none overflow-hidden rounded-xl border border-white/[0.12] bg-[#1b1f26] shadow-2xl"
              >
                <img
                  src="/chess/board/glass.webp"
                  alt=""
                  draggable={false}
                  className="pointer-events-none absolute inset-0 h-full w-full select-none object-cover"
                />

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
                            dragPiece?.active && dragPiece.from === sq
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
                                      ? "cursor-grab active:cursor-grabbing"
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
                                  className={`pointer-events-none h-3 w-3 rounded-full sm:h-3.5 sm:w-3.5 ${
                                    isPremoveMode
                                      ? "bg-rose-400/65"
                                      : "bg-white/35"
                                  }`}
                                />
                              )}
                              {isTarget && piece && (
                                <span
                                  className={`pointer-events-none absolute inset-1 rounded-full border-[3px] ${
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

                {!hasStartedMatch && (
                  <div
                    aria-label="Board locked until an opponent is selected"
                    className="pointer-events-auto absolute inset-0 z-20 cursor-not-allowed bg-black/25"
                  />
                )}
              </div>

              {manualFlip ? botBarNode : playerBarNode}
            </div>
          </div>

          {/* Right Column: Opponent Catalog or Moves + Replay Toolbar */}
          <div className="w-full md:relative md:min-w-[340px] md:flex-1">
            <div className="flex min-h-0 w-full flex-col gap-3 md:absolute md:inset-0">
              {!hasStartedMatch ? (
                <div className="flex min-h-[260px] flex-1 flex-col overflow-hidden rounded-xl border border-white/[0.08] bg-[#141418]">
                  <div className="flex items-center justify-between border-b border-white/[0.07] px-4 py-3">
                    <span className="font-mono-ui text-[11px] tracking-[0.18em] text-zinc-400">
                      CHOOSE YOUR OPPONENT
                    </span>
                    <FastModeLightningButton
                      fastMode={fastMode}
                      onToggle={handleToggleFastMode}
                    />
                  </div>

                  <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3.5">
                    {CHESS_BOT_PROFILES.map((profile) => {
                      const isPicked = previewBotId === profile.id;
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
                          className={`group flex w-full flex-col rounded-xl border p-4 text-left transition-all ${
                            isPicked
                              ? "border-white/40 bg-[#23232c] ring-1 ring-white/20"
                              : "border-white/[0.08] bg-[#1a1a20]/90 hover:border-white/25 hover:bg-[#202028]"
                          }`}
                        >
                          <div className="flex items-center gap-3.5">
                            <img
                              src={profile.avatarUrl}
                              alt={profile.displayName}
                              className="h-14 w-14 shrink-0 rounded-xl border border-white/15 bg-zinc-900 object-cover transition-transform duration-300 group-hover:scale-105"
                            />
                            <div className="min-w-0 flex-1">
                              <p className="text-sm font-semibold text-white sm:text-[15px]">
                                {profile.name}{" "}
                                <span className="font-mono-ui text-xs font-normal text-zinc-400">
                                  ({profile.rating})
                                </span>
                              </p>
                              <div className="mt-1.5 flex flex-wrap items-center gap-2">
                                <span className="font-mono-ui rounded bg-white/[0.08] px-2 py-0.5 text-[11px] text-zinc-200">
                                  {profile.tagline}
                                </span>
                              </div>
                            </div>
                          </div>

                          <p className="mt-3 text-xs leading-relaxed text-zinc-400">
                            {profile.description}
                          </p>

                          <div className="mt-2.5 flex flex-col items-end gap-1 self-end">
                            <div className="font-mono-ui flex items-center gap-1.5 text-[11px] tabular-nums">
                              <span className="text-emerald-400">W {wins}</span>
                              <span className="text-zinc-600">/</span>
                              <span className="text-zinc-400">D {draws}</span>
                              <span className="text-zinc-600">/</span>
                              <span className="text-rose-400">L {losses}</span>
                            </div>
                            <div className="flex h-1 w-24 overflow-hidden rounded-full bg-white/10">
                              <div
                                className="h-full bg-emerald-400"
                                style={{ width: `${winPct}%` }}
                              />
                              <div
                                className="h-full bg-zinc-400"
                                style={{ width: `${drawPct}%` }}
                              />
                              <div
                                className="h-full bg-rose-400"
                                style={{ width: `${lossPct}%` }}
                              />
                            </div>
                          </div>
                        </button>
                      );
                    })}

                    <div className="flex items-center gap-3.5 rounded-xl border border-dashed border-white/15 bg-white/[0.02] p-4">
                      <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full border border-dashed border-white/20 text-base font-medium text-zinc-500">
                        +
                      </div>
                      <div>
                        <p className="text-sm font-medium text-zinc-400">
                          More bots coming soon
                        </p>
                        <p className="font-mono-ui mt-0.5 text-[11px] text-zinc-600">
                          Higher Elo checkpoints
                        </p>
                      </div>
                    </div>
                  </div>

                  {/* Start Match Footer */}
                  <div className="space-y-2.5 border-t border-white/[0.07] bg-[#121216] p-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono-ui text-[11px] text-zinc-400">
                        Play as
                      </span>
                      <div className="grid grid-cols-3 gap-1 rounded-lg border border-white/[0.08] bg-[#1a1a20] p-0.5">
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
                            className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors ${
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
                      disabled={!previewBotId}
                      className="flex w-full items-center justify-center gap-2 rounded-xl bg-white py-2.5 text-xs font-semibold text-black transition-all hover:bg-zinc-200 disabled:cursor-not-allowed disabled:bg-white/10 disabled:text-zinc-500 sm:text-sm"
                    >
                      <Play className="h-3.5 w-3.5 fill-current" />
                      <span>
                        {displayedBotProfile
                          ? `Play vs ${displayedBotProfile.displayName}`
                          : "Select a bot to play"}
                      </span>
                    </button>
                  </div>
                </div>
              ) : (
                <div className="flex min-h-[260px] flex-1 flex-col overflow-hidden rounded-xl border border-white/[0.08] bg-[#141418]">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.07] px-4 py-3">
                    <span className="font-mono-ui text-[11px] tracking-[0.18em] text-zinc-400">
                      MOVES
                    </span>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {preMoves.length > 0 && isViewingLive && !isGameOver && (
                        <button
                          type="button"
                          onClick={clearQueuedPremoves}
                          className="font-mono-ui rounded border border-rose-400/30 bg-rose-500/15 px-2 py-0.5 text-[10px] text-rose-300 transition-colors hover:bg-rose-500/25"
                        >
                          Cancel premove ({preMoves.length})
                        </button>
                      )}
                      {!isViewingLive && (
                        <button
                          type="button"
                          onClick={jumpToLive}
                          className="font-mono-ui rounded border border-white/15 bg-white/[0.06] px-2 py-0.5 text-[10px] text-zinc-200 transition-colors hover:bg-white/[0.12]"
                        >
                          Live
                        </button>
                      )}
                      <FastModeLightningButton
                        fastMode={fastMode}
                        onToggle={handleToggleFastMode}
                      />
                      <button
                        type="button"
                        onClick={handleSwitchBot}
                        className="rounded-md border border-white/[0.08] bg-[#1c1c21] px-2 py-1 text-[10px] text-zinc-300 transition-colors hover:border-white/20 hover:text-white"
                      >
                        Switch Bot
                      </button>
                      {!isGameOver && historyEntries.length > 0 && (
                        <button
                          type="button"
                          onClick={handleResign}
                          title="Resign game"
                          aria-label="Resign game"
                          className="inline-flex items-center gap-1 rounded-md border border-rose-500/20 bg-rose-500/10 px-2 py-1 text-[10px] text-rose-300 transition-colors hover:border-rose-400/40 hover:bg-rose-500/20"
                        >
                          <Flag className="h-3 w-3" />
                          <span>Resign</span>
                        </button>
                      )}
                      {(isGameOver || historyEntries.length > 0) && (
                        <button
                          type="button"
                          onClick={handleRematch}
                          title="New game"
                          aria-label="New game"
                          className="inline-flex items-center gap-1 rounded-md border border-white/[0.08] bg-[#1c1c21] px-2 py-1 text-[10px] text-zinc-300 transition-colors hover:border-white/20 hover:text-white"
                        >
                          <RotateCcw className="h-3 w-3" />
                          <span>Reset</span>
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="max-h-64 min-h-0 flex-1 overflow-y-auto px-3 py-2 md:max-h-none">
                    {moveRows.length === 0 ? (
                      <p className="py-8 text-center text-xs text-zinc-500">
                        Make your first move on the board to start.
                      </p>
                    ) : (
                      <div className="space-y-0.5">
                        {moveRows.map((row) => (
                          <div
                            key={row.moveNumber}
                            className="font-mono-ui grid grid-cols-[2.5rem_1fr_3.2rem_1fr_3.2rem] items-center gap-x-2 rounded-md px-2.5 py-1.5 text-xs sm:text-[13px] odd:bg-white/[0.025]"
                          >
                            <span className="text-zinc-500">
                              {row.moveNumber}.
                            </span>

                            <button
                              type="button"
                              onClick={() => {
                                setIsReplaying(false);
                                setViewPly(row.white.ply);
                              }}
                              className={`rounded px-1.5 py-0.5 text-left transition-colors ${
                                currentHighlightedPly === row.white.ply
                                  ? "bg-white/[0.14] font-semibold text-white"
                                  : "text-zinc-100 hover:bg-white/[0.06]"
                              }`}
                            >
                              {row.white.san}
                            </button>
                            <span className="pr-2 text-right text-[11px] text-zinc-500 tabular-nums">
                              {row.white.durationSec.toFixed(1)}s
                            </span>

                            {row.black ? (
                              <>
                                <button
                                  type="button"
                                  onClick={() => {
                                    if (!row.black) return;
                                    setIsReplaying(false);
                                    setViewPly(row.black.ply);
                                  }}
                                  className={`rounded px-1.5 py-0.5 text-left transition-colors ${
                                    currentHighlightedPly === row.black.ply
                                      ? "bg-white/[0.14] font-semibold text-white"
                                      : "text-zinc-300 hover:bg-white/[0.06]"
                                  }`}
                                >
                                  {row.black.san}
                                </button>
                                <span className="text-right text-[11px] text-zinc-500 tabular-nums">
                                  {row.black.durationSec.toFixed(1)}s
                                </span>
                              </>
                            ) : (
                              <>
                                <span />
                                <span />
                              </>
                            )}
                          </div>
                        ))}
                        <div ref={movesEndRef} />
                      </div>
                    )}
                  </div>

                  {gameOverMessage && (
                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.08] bg-[#18181e] px-3.5 py-2.5">
                      <div className="min-w-0">
                        <p className="truncate text-xs font-semibold text-white sm:text-[13px]">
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
                          className="inline-flex items-center gap-1.5 rounded-lg bg-white px-3 py-1.5 text-[11px] font-semibold text-black transition-colors hover:bg-zinc-200"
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
                  )}
                </div>
              )}

              {/* Bottom 5 Replay Controls */}
              <div className="grid grid-cols-5 gap-2.5">
                <button
                  type="button"
                  onClick={jumpToStart}
                  disabled={
                    historyEntries.length === 0 || currentHighlightedPly === 0
                  }
                  aria-label="Jump to start position"
                  className="flex h-11 items-center justify-center rounded-xl border border-white/[0.08] bg-[#18181d] text-zinc-300 transition-colors hover:border-white/20 hover:bg-[#222229] hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <ChevronsLeft className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={stepBack}
                  disabled={
                    historyEntries.length === 0 || currentHighlightedPly === 0
                  }
                  aria-label="Previous move"
                  className="flex h-11 items-center justify-center rounded-xl border border-white/[0.08] bg-[#18181d] text-zinc-300 transition-colors hover:border-white/20 hover:bg-[#222229] hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <ChevronLeft className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={toggleReplay}
                  disabled={historyEntries.length === 0}
                  aria-label={
                    isReplaying ? "Pause replay" : "Play move replay"
                  }
                  className="flex h-11 items-center justify-center rounded-xl border border-white/[0.08] bg-[#18181d] text-zinc-200 transition-colors hover:border-white/20 hover:bg-[#222229] hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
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
                  className="flex h-11 items-center justify-center rounded-xl border border-white/[0.08] bg-[#18181d] text-zinc-300 transition-colors hover:border-white/20 hover:bg-[#222229] hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <ChevronRight className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={jumpToLive}
                  disabled={isViewingLive}
                  aria-label="Jump to latest live position"
                  className="flex h-11 items-center justify-center rounded-xl border border-white/[0.08] bg-[#18181d] text-zinc-300 transition-colors hover:border-white/20 hover:bg-[#222229] hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <ChevronsRight className="h-4 w-4" />
                </button>
              </div>
            </div>
          </div>
        </div>
      </main>

      {/* Username Prompt Dialog */}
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
              BEFORE STARTING, TYPE IN YOUR USERNAME:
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
              START GAME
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
      {dragPiece && dragPiece.active && (
        <div
          style={{
            left: dragPiece.clientX,
            top: dragPiece.clientY,
          }}
          className="pointer-events-none fixed z-[110] h-16 w-16 -translate-x-1/2 -translate-y-1/2 sm:h-[4.25rem] sm:w-[4.25rem]"
        >
          <ChessPieceIcon
            type={dragPiece.piece.type}
            color={dragPiece.piece.color}
            className="h-full w-full drop-shadow-[0_8px_16px_rgba(0,0,0,0.65)]"
          />
        </div>
      )}
    </div>
  );
}
