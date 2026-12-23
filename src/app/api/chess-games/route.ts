import { NextRequest, NextResponse } from "next/server";
import { createServerSupabaseClient } from "@/lib/supabase/server";

const USERNAME_REGEX = /^[A-Za-z0-9_]{6,20}$/;

function extractClientIp(request: NextRequest): string | null {
  const forwardedFor = request.headers.get("x-forwarded-for");
  if (forwardedFor) {
    const firstIp = forwardedFor.split(",")[0]?.trim();
    if (firstIp) return firstIp;
  }
  const realIp = request.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  return null;
}

export async function GET() {
  try {
    const supabase = await createServerSupabaseClient();
    if (!supabase) {
      return NextResponse.json(
        { records: {}, source: "local-fallback" },
        { status: 200, headers: { "Cache-Control": "no-store" } }
      );
    }

    const { data, error } = await supabase.rpc("get_chess_bot_records");
    if (error || !Array.isArray(data)) {
      return NextResponse.json(
        { records: {}, error: "Failed to load bot records." },
        { status: 500, headers: { "Cache-Control": "no-store" } }
      );
    }

    const records: Record<string, { wins: number; draws: number; losses: number }> =
      {};
    for (const row of data) {
      if (row && typeof row.bot_id === "string") {
        records[row.bot_id] = {
          wins: Number(row.wins ?? 0),
          draws: Number(row.draws ?? 0),
          losses: Number(row.losses ?? 0),
        };
      }
    }

    return NextResponse.json(
      { records, source: "supabase" },
      { status: 200, headers: { "Cache-Control": "no-store" } }
    );
  } catch {
    return NextResponse.json(
      { records: {}, error: "Failed to load bot records." },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();

    const sessionId = String(body.session_id ?? "").trim();
    const botId = String(body.bot_id ?? "").trim();
    const playerColor = body.player_color === "b" ? "b" : "w";
    const finalFen = String(body.final_fen ?? "").trim();

    if (!sessionId || !botId || !finalFen) {
      return NextResponse.json(
        { error: "session_id, bot_id, and final_fen are required." },
        { status: 400 }
      );
    }

    let playerName: string | null = null;
    if (body.player_name !== undefined && body.player_name !== null) {
      const trimmed = String(body.player_name).trim();
      if (trimmed.length > 0) {
        if (!USERNAME_REGEX.test(trimmed)) {
          return NextResponse.json(
            {
              error:
                "Username must be 6-20 characters (letters, numbers, and underscore only).",
            },
            { status: 400 }
          );
        }
        playerName = trimmed;
      }
    }

    const status =
      body.status === "completed" || body.status === "abandoned"
        ? body.status
        : "in_progress";

    const moves = Array.isArray(body.moves) ? body.moves : [];
    const moveCount =
      typeof body.move_count === "number" && Number.isFinite(body.move_count)
        ? body.move_count
        : moves.length;

    const pgn = typeof body.pgn === "string" ? body.pgn : "";
    const result =
      typeof body.result === "string" && body.result.trim()
        ? body.result.trim()
        : null;
    const termination =
      typeof body.termination === "string" && body.termination.trim()
        ? body.termination.trim()
        : null;

    const playerIp = extractClientIp(request);

    const supabase = await createServerSupabaseClient();
    if (!supabase) {
      return NextResponse.json(
        { ok: true, source: "local-fallback" },
        { status: 200 }
      );
    }

    const { error } = await supabase.rpc("upsert_chess_game", {
      p_session_id: sessionId,
      p_bot_id: botId,
      p_player_color: playerColor,
      p_player_name: playerName,
      p_player_ip: playerIp,
      p_status: status,
      p_result: result,
      p_termination: termination,
      p_pgn: pgn,
      p_moves: moves,
      p_move_count: moveCount,
      p_final_fen: finalFen,
    });

    if (error) {
      return NextResponse.json(
        { ok: false, error: "Failed to persist chess game." },
        { status: 500 }
      );
    }

    return NextResponse.json({ ok: true, source: "supabase" }, { status: 200 });
  } catch {
    return NextResponse.json(
      { ok: false, error: "Invalid request payload." },
      { status: 400 }
    );
  }
}
