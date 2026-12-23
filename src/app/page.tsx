import { Suspense } from "react";
import ChessArena from "@/components/chess/ChessArena";

export default function HomePage() {
  const portfolioUrl = process.env.NEXT_PUBLIC_PORTFOLIO_URL?.trim() || null;

  return (
    <Suspense fallback={<div className="min-h-screen bg-[#0a0a0a]" />}>
      <ChessArena portfolioUrl={portfolioUrl} />
    </Suspense>
  );
}
