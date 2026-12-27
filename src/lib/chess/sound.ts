import type { Chess, Move } from "chess.js";

export type ChessSoundCue =
  | "capture"
  | "castle"
  | "game-end"
  | "game-start"
  | "gift-explosion"
  | "gift-jingle"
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
  "gift-explosion",
  "gift-jingle",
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
  /** The only sound allowed to be audible at any moment. */
  private current: HTMLAudioElement | null = null;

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
    if (muted) this.stop();
  }

  public isMuted(): boolean {
    return this.muted;
  }

  public play(cue: ChessSoundCue): void {
    if (typeof window === "undefined" || this.muted) return;
    this.stop();
    this.playWithFallback(cue, 0);
  }

  private stop(): void {
    this.current?.pause();
    this.current = null;
  }

  private playWithFallback(cue: ChessSoundCue, formatIndex: number): void {
    if (formatIndex >= this.formatOrder.length) return;

    const src = this.getSourceUrl(cue, formatIndex);
    const cached = formatIndex === 0 ? this.cache.get(cue) : undefined;
    const player = cached ?? new Audio(src);
    this.current = player;

    try {
      player.currentTime = 0;
    } catch {
      // Ignore seek failures before metadata load
    }

    const playPromise = player.play();
    if (playPromise && typeof playPromise.catch === "function") {
      playPromise.catch((err: unknown) => {
        // Only try the next format if this file can't be played. A sound cut off
        // by a newer one (AbortError) or blocked by autoplay must not replay.
        if (
          this.current === player &&
          err instanceof DOMException &&
          err.name === "NotSupportedError"
        ) {
          this.playWithFallback(cue, formatIndex + 1);
        }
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
    } else if (move.isCapture() || move.isEnPassant()) {
      this.play("capture");
    } else {
      this.play(isOpponentMove ? "move-opponent" : "move-self");
    }
  }
}
