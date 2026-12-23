"use client";

import { useState } from "react";
import type { Color, PieceSymbol } from "chess.js";

interface ChessPieceIconProps {
  type: PieceSymbol;
  color: Color;
  className?: string;
}

const PIECE_NAMES: Record<PieceSymbol, string> = {
  p: "pawn",
  n: "knight",
  b: "bishop",
  r: "rook",
  q: "queen",
  k: "king",
};

function ChessPieceSvgFallback({
  type,
  color,
  className = "h-[92%] w-[92%]",
}: ChessPieceIconProps) {
  const isWhite = color === "w";
  const fill = isWhite ? "#f4f4f5" : "#141418";
  const stroke = isWhite ? "#18181b" : "#a1a1aa";
  const accent = isWhite ? "#27272a" : "#71717a";

  switch (type) {
    case "p":
      return (
        <svg viewBox="0 0 45 45" className={className} aria-hidden="true">
          <path
            d="M22.5 9a4 4 0 0 0-4 4c0 1.44.76 2.7 1.9 3.41-2.55 1.3-4.29 3.97-4.29 7.05 0 2.02.75 3.87 1.99 5.27-3.04 1.46-5.29 4.71-5.6 9.27h20c-.31-4.56-2.56-7.81-5.6-9.27 1.24-1.4 1.99-3.25 1.99-5.27 0-3.08-1.74-5.75-4.29-7.05A4 4 0 0 0 26.5 13a4 4 0 0 0-4-4z"
            fill={fill}
            stroke={stroke}
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "r":
      return (
        <svg viewBox="0 0 45 45" className={className} aria-hidden="true">
          <g
            fill={fill}
            stroke={stroke}
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M9 39h27v-3H9v3zM12 36v-4h21v4H12zM11 14V9h4v2h5V9h5v2h5V9h4v5" />
            <path d="M34 14l-3 3H14l-3-3" />
            <path d="M31 17v12.5H14V17" />
            <path d="M31 29.5l1.5 2.5h-20l1.5-2.5" />
          </g>
        </svg>
      );
    case "n":
      return (
        <svg viewBox="0 0 45 45" className={className} aria-hidden="true">
          <g
            fill={fill}
            stroke={stroke}
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M22 10c10.5 1 16.5 8 16 29H15c0-9 10-6.5 8-21" />
            <path d="M24 18c.38 2.91-5.55 7.37-8 9-3 2-2.82 4.34-5 4-1.04-.94 1.41-3.04 0-3-1 0 .19 1.23-1 2-1 0-4 1-4-4 0-2 6-12 6-12s1.89-1.9 2-3.5c-.73-.99-.5-2-.5-3 1-1 3 2.5 3 2.5h2s.78-1.99 2.5-3c1 0 1 3 1 3" />
            <circle cx="15" cy="15.5" r="1" fill={accent} stroke="none" />
          </g>
        </svg>
      );
    case "b":
      return (
        <svg viewBox="0 0 45 45" className={className} aria-hidden="true">
          <g
            fill={fill}
            stroke={stroke}
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M9 36c3.39-.97 10.11.43 13.5-2 3.39 2.43 10.11 1.03 13.5 2 0 0 1.65.54 3 2-.68.97-1.65.99-3 .5-3.39-.97-10.11.46-13.5-1-3.39 1.46-10.11.03-13.5 1-1.35.49-2.32.47-3-.5 1.35-1.94 3-2 3-2z" />
            <path d="M15 32c2.5 2.5 12.5 2.5 15 0 .5-1.5 0-2 0-2 0-2.5-2.5-4-2.5-4 5.5-1.5 6-11.5-5-15.5-11 4-10.5 14-5 15.5 0 0-2.5 1.5-2.5 4 0 0-.5.5 0 2z" />
            <circle cx="22.5" cy="8" r="2.5" />
            <path d="M17.5 26h10M15 30h15M22.5 15.5v5M20 18h5" stroke={accent} />
          </g>
        </svg>
      );
    case "q":
      return (
        <svg viewBox="0 0 45 45" className={className} aria-hidden="true">
          <g
            fill={fill}
            stroke={stroke}
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <circle cx="6" cy="12" r="2.5" />
            <circle cx="14" cy="9" r="2.5" />
            <circle cx="22.5" cy="8" r="2.5" />
            <circle cx="31" cy="9" r="2.5" />
            <circle cx="39" cy="12" r="2.5" />
            <path d="M9 26c8.5-1.5 21-1.5 27 0l2.5-12.5L31 25l-.3-14.1-5.2 13.6-3-14.5-3 14.5-5.2-13.6L14 25 6.5 13.5 9 26z" />
            <path d="M9 26c0 2 1.5 2 2.5 4 1 1.5 1 1 .5 3.5-1.5 1-1.5 2.5-1.5 2.5-1.5 1.5.5 2.5.5 2.5 6.5 1 16.5 1 23 0 0 0 1.5-1 0-2.5 0 0 .5-1.5-1-2.5-.5-2.5-.5-2 .5-3.5 1-2 2.5-2 2.5-4-8.5-1.5-18.5-1.5-27 0z" />
          </g>
        </svg>
      );
    case "k":
      return (
        <svg viewBox="0 0 45 45" className={className} aria-hidden="true">
          <g
            fill={fill}
            stroke={stroke}
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M22.5 11.63V6M20 8h5" />
            <path d="M22.5 25s4.5-7.5 3-10.5c0 0-1-2.5-3-2.5s-3 2.5-3 2.5c-1.5 3 3 10.5 3 10.5" />
            <path d="M11.5 37c5.5 3.5 15.5 3.5 21 0v-7s9-4.5 6-10.5c-4-6.5-13.5-3.5-16 4V27v-3.5c-3.5-7.5-13-10.5-16-4-3 6 5 10 5 10V37z" />
            <path d="M11.5 30c5.5-3 15.5-3 21 0M11.5 33.5c5.5-3 15.5-3 21 0" stroke={accent} />
          </g>
        </svg>
      );
  }
}

/**
 * Renders the chess.com piece PNG with automatic SVG fallback if an asset fails to load.
 */
export function ChessPieceIcon({
  type,
  color,
  className = "h-[92%] w-[92%]",
}: ChessPieceIconProps) {
  const src = `/chess/pieces/${color}${type}.png`;
  const [failedSrc, setFailedSrc] = useState<string | null>(null);

  if (failedSrc === src) {
    return (
      <ChessPieceSvgFallback type={type} color={color} className={className} />
    );
  }

  return (
    <img
      src={src}
      alt={`${color === "w" ? "White" : "Black"} ${PIECE_NAMES[type]}`}
      draggable={false}
      onError={() => setFailedSrc(src)}
      className={`${className} pointer-events-none select-none object-contain drop-shadow-[0_2px_4px_rgba(0,0,0,0.45)]`}
    />
  );
}
