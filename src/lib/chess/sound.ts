import type { Chess, Move } from "chess.js";

export type ChessSoundCue =
  | "capture"
  | "castle"
  | "game-end"
  | "game-start"
  | "illegal"
  | "move-check"
  | "move-opponent"
  | "move-self"
  | "premove"
  | "promote"
  | "tenseconds";

const SOUND_CUES: readonly ChessSoundCue[] = [
  "capture",
  "castle",
  "game-end",
  "game-start",
  "illegal",
  "move-check",
  "move-opponent",
  "move-self",
  "premove",
  "promote",
  "tenseconds",
];

const AUDIO_FORMATS: ReadonlyArray<{ ext: "mp3" | "webm" | "ogg"; mime: string }> = [
  { ext: "mp3", mime: "audio/mpeg" },
  { ext: "webm", mime: 'audio/webm; codecs="opus"' },
  { ext: "ogg", mime: 'audio/ogg; codecs="vorbis"' },
];

/**
 * Sound controller using the chess.com audio cues under `/chess/sounds/`
 * with automatic format fallback (`.mp3` -> `.webm` -> `.ogg`).
 */
export class ChessSoundPlayer {
  private muted = false;
  private formatOrder: Array<"mp3" | "webm" | "ogg"> = ["mp3", "webm", "ogg"];
  private cache = new Map<ChessSoundCue, HTMLAudioElement>();
  private preloaded = false;

  constructor() {
    if (typeof window !== "undefined") {
      this.detectPreferredFormats();
    }
  }

  private detectPreferredFormats(): void {
    try {
      const probe = document.createElement("audio");
      const preferred: Array<"mp3" | "webm" | "ogg"> = [];
      const fallback: Array<"mp3" | "webm" | "ogg"> = [];

      for (const fmt of AUDIO_FORMATS) {
        const support = probe.canPlayType(fmt.mime);
        if (support === "probably" || support === "maybe") {
          preferred.push(fmt.ext);
        } else {
          fallback.push(fmt.ext);
        }
      }

      if (preferred.length > 0) {
        this.formatOrder = [...preferred, ...fallback];
      }
    } catch {
      this.formatOrder = ["mp3", "webm", "ogg"];
    }
  }

  private getSourceUrl(cue: ChessSoundCue, formatIndex: number): string {
    const ext = this.formatOrder[formatIndex] ?? "mp3";
    return `/chess/sounds/${cue}.${ext}`;
  }

  public preload(): void {
    if (typeof window === "undefined" || this.preloaded) return;
    this.preloaded = true;

    for (const cue of SOUND_CUES) {
      const audio = new Audio(this.getSourceUrl(cue, 0));
      audio.preload = "auto";
      this.cache.set(cue, audio);
    }
  }

  public setMuted(muted: boolean): void {
    this.muted = muted;
  }

  public isMuted(): boolean {
    return this.muted;
  }

  public play(cue: ChessSoundCue): void {
    if (typeof window === "undefined" || this.muted) return;
    this.playWithFallback(cue, 0);
  }

  private playWithFallback(cue: ChessSoundCue, formatIndex: number): void {
    if (formatIndex >= this.formatOrder.length) return;

    const src = this.getSourceUrl(cue, formatIndex);
    const cached = formatIndex === 0 ? this.cache.get(cue) : undefined;
    const base = cached ?? new Audio(src);

    // Clone when cached element is actively playing so rapid cues never clip
    const player =
      cached && !cached.paused && cached.currentTime > 0
        ? (cached.cloneNode(true) as HTMLAudioElement)
        : base;

    if (player !== base || player.src !== src) {
      player.src = src;
    }

    try {
      player.currentTime = 0;
    } catch {
      // Ignore seek failures before metadata load
    }

    const playPromise = player.play();
    if (playPromise && typeof playPromise.catch === "function") {
      playPromise.catch((err: unknown) => {
        if (
          err instanceof DOMException &&
          err.name === "NotAllowedError"
        ) {
          // Browser blocked audio before first user gesture; do not cascade formats
          return;
        }
        this.playWithFallback(cue, formatIndex + 1);
      });
    }
  }

  /**
   * Plays the appropriate cue for an executed chess move following standard
   * check > castle > promotion > capture > quiet move priority.
   */
  public playForMove(
    move: Move,
    boardAfter: Chess,
    isOpponentMove: boolean
  ): void {
    if (boardAfter.inCheck()) {
      this.play("move-check");
    } else if (move.isKingsideCastle() || move.isQueensideCastle()) {
      this.play("castle");
    } else if (move.promotion) {
      this.play("promote");
    } else if (move.isCapture()) {
      this.play("capture");
    } else {
      this.play(isOpponentMove ? "move-opponent" : "move-self");
    }

    if (boardAfter.isGameOver()) {
      window.setTimeout(() => {
        this.play("game-end");
      }, 140);
    }
  }
}
