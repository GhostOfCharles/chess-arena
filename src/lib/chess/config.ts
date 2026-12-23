export type ChessBotId = "hershey-800" | "scholar-1300" | "trickster-1700";

export type ChessBotAccent = "emerald" | "amber" | "purple";

export type TrapBookMode = "off" | "white" | "black" | "both";

export interface ChessBotRecord {
  readonly wins: number;
  readonly draws: number;
  readonly losses: number;
}

export interface ChessBotProfile {
  readonly id: ChessBotId;
  readonly name: string;
  readonly rating: number;
  readonly displayName: string;
  readonly tagline: string;
  readonly gamesTrained: string;
  readonly record: ChessBotRecord;
  readonly description: string;
  readonly avatarUrl: string;
  readonly cutoutAvatarUrl: string;
  readonly accent: ChessBotAccent;
  readonly temperature: number;
  readonly safe: boolean;
  readonly trapBook: TrapBookMode;
  readonly modelUrl: string;
  readonly fallbackModelUrl: string | null;
}

export interface ChessBotConfig {
  readonly wasmUrl: string;
  readonly aggression: number;
  readonly minFastDelayMs: number;
  readonly maxFastDelayMs: number;
}

function deriveSupabaseChessModelUrl(bucket: string, filename: string): string | null {
  const rawUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  if (!rawUrl || !rawUrl.startsWith("http") || rawUrl.includes("your-project-id")) {
    return null;
  }
  try {
    const origin = new URL(rawUrl).origin;
    return `${origin}/storage/v1/object/public/${bucket}/${filename}`;
  } catch {
    return null;
  }
}

export const CHESS_BOT_PROFILES: readonly ChessBotProfile[] = [
  {
    id: "hershey-800",
    name: "Hershey",
    rating: 800,
    displayName: "Hershey (800)",
    tagline: "Advanced Beginner",
    gamesTrained: "100K games",
    record: { wins: 0, draws: 0, losses: 0 },
    description:
      "Trained on Chess.com games, perfect for casual play.",
    avatarUrl: "/avatars/hershey.webp",
    cutoutAvatarUrl: "/avatars/bg-removed/hershey.png",
    accent: "emerald",
    temperature: 0.8,
    safe: false,
    trapBook: "off",
    modelUrl:
      process.env.NEXT_PUBLIC_CHESS_MODEL_URL?.trim() || "/models/chess-bot.onnx",
    fallbackModelUrl: deriveSupabaseChessModelUrl("chess-assets", "chess-bot.onnx"),
  },
  {
    id: "scholar-1300",
    name: "Scholar Hershey",
    rating: 1300,
    displayName: "Scholar Hershey (1300)",
    tagline: "Intermediate",
    gamesTrained: "150K games",
    record: { wins: 0, draws: 0, losses: 0 },
    description:
      "Trained on Chess.com games, much more tactical and harder to beat.",
    avatarUrl: "/avatars/scholar-hershey.webp",
    cutoutAvatarUrl: "/avatars/bg-removed/scholar-hershey.png",
    accent: "amber",
    temperature: 0.3,
    safe: false,
    trapBook: "off",
    modelUrl:
      process.env.NEXT_PUBLIC_CHESS_SCHOLAR_MODEL_URL?.trim() ||
      "/models/scholar-hershey.onnx",
    fallbackModelUrl: deriveSupabaseChessModelUrl("chess-scholar", "scholar-hershey.onnx"),
  },
  {
    id: "trickster-1700",
    name: "Trickster Hershey",
    rating: 1550,
    displayName: "Trickster Hershey (1550)",
    tagline: "Advanced",
    gamesTrained: "200K games",
    record: { wins: 0, draws: 0, losses: 0 },
    description:
      "Trained on Chess.com games and fine-tuned to be aggressive, watch out for tricks.",
    avatarUrl: "/avatars/trickster-hershey.webp",
    cutoutAvatarUrl: "/avatars/bg-removed/trickster-hershey.png",
    accent: "purple",
    temperature: 0.2,
    safe: true,
    trapBook: "both",
    modelUrl:
      process.env.NEXT_PUBLIC_CHESS_TRICKSTER_MODEL_URL?.trim() ||
      "/models/trickster-hershey.onnx",
    fallbackModelUrl: deriveSupabaseChessModelUrl("chess-trickster", "trickster-hershey.onnx"),
  },
];

export function getChessBotProfile(botId: ChessBotId): ChessBotProfile {
  return (
    CHESS_BOT_PROFILES.find((profile) => profile.id === botId) ??
    CHESS_BOT_PROFILES[0]
  );
}

export const CHESS_BOT_CONFIG: ChessBotConfig = {
  wasmUrl:
    process.env.NEXT_PUBLIC_CHESS_WASM_URL?.trim() ||
    "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort-wasm-simd-threaded.wasm",
  aggression: 0.3,
  minFastDelayMs: 400,
  maxFastDelayMs: 900,
};
