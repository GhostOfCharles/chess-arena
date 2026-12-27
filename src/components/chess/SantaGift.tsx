"use client";

import { useEffect, useRef } from "react";
import { motion } from "framer-motion";
import type { Square } from "chess.js";

export type SantaGiftPhase = "highlight" | "fall" | "impact";

export const SANTA_GIFT_MS: Record<SantaGiftPhase, number> = {
  highlight: 0, // start falling 0.5s after the jingle begins
  fall: 1000,
  impact: 1800, // length of the explosion sprite sheet
};

/** Pause after Santa's move so its sound is not cut off by the jingle. */
export const SANTA_GIFT_LEAD_MS = 400;

const SHEET_URL = "/chess/board/explosion-sheet.webp";
const SHEET_COLS = 6;
const SHEET_FRAMES = 36;
let sheet: HTMLImageElement | null = null;

/** Fetch the sprite sheet ahead of time so the first explosion is not blank. */
export function preloadSantaGift(): void {
  if (sheet) return;
  sheet = new Image();
  sheet.src = SHEET_URL;
  // Decode now too, so the first frame paints the moment the gift lands.
  sheet.decode().catch(() => {
    sheet = null;
  });
}

/** Plays the keyed green-screen explosion, timed by the clock rather than frame count. */
function Explosion() {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const startedAt = performance.now();
    let raf = 0;
    const draw = (now: number) => {
      const progress = Math.max(0, now - startedAt) / SANTA_GIFT_MS.impact;
      const frame = Math.min(SHEET_FRAMES - 1, Math.floor(progress * SHEET_FRAMES));
      const el = ref.current;
      if (el) {
        const x = ((frame % SHEET_COLS) / (SHEET_COLS - 1)) * 100;
        const y = (Math.floor(frame / SHEET_COLS) / (SHEET_COLS - 1)) * 100;
        el.style.backgroundPosition = `${x}% ${y}%`;
        el.style.opacity = String(Math.min(1, Math.max(0, (1 - progress) * 4)));
      }
      if (progress < 1) raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, []);

  // Four squares wide, centred on the target.
  return (
    <div
      ref={ref}
      className="absolute -left-[150%] -top-[150%] h-[400%] w-[400%] bg-no-repeat"
      style={{ backgroundImage: `url(${SHEET_URL})`, backgroundSize: "600% 600%" }}
    />
  );
}

function GiftBox() {
  return (
    <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full">
      <path fill="#1a0d0d" d="M1 4h14v4h-1v7H2V8H1z" />
      <path fill="#c92a2a" d="M2 5h12v2H2zM3 8h10v6H3z" />
      <path fill="#8f1d1d" d="M11 8h2v6h-2z" />
      <path fill="#ffd447" d="M7 5h2v9H7zM4 1h3v1h2V1h3v3H9V3H7v1H4z" />
    </svg>
  );
}

/** Overlay drawn inside the board; positioned in squares, so any board size works. */
export function SantaGiftOverlay({
  square,
  phase,
  flipped,
}: {
  square: Square;
  phase: SantaGiftPhase;
  flipped: boolean;
}) {
  const file = square.charCodeAt(0) - 97;
  const rank = Number(square[1]) - 1;
  const col = flipped ? 7 - file : file;
  const row = flipped ? rank : 7 - rank;

  return (
    <div className="pointer-events-none absolute inset-0 z-[30]">
      <div
        className="absolute h-[12.5%] w-[12.5%]"
        style={{ left: `${col * 12.5}%`, top: `${row * 12.5}%` }}
      >
        {phase !== "impact" && (
          <div
            className="absolute -inset-[15%]"
            style={{
              background:
                "radial-gradient(circle, rgba(239,35,35,0.75) 0%, rgba(239,35,35,0.4) 45%, transparent 70%)",
            }}
          />
        )}
        {phase === "fall" && (
          <motion.div
            className="absolute inset-[4%] drop-shadow-xl"
            initial={{ y: "-260%", scale: 2.4, rotate: 720, opacity: 0 }}
            animate={{ y: "0%", scale: 1, rotate: 0, opacity: 1 }}
            // Accelerates all the way down, so it is still moving when it blows.
            transition={{
              duration: SANTA_GIFT_MS.fall / 1000,
              ease: "easeIn",
              opacity: { duration: 0.2 },
            }}
          >
            <GiftBox />
          </motion.div>
        )}
        {phase === "impact" && <Explosion />}
      </div>
    </div>
  );
}
