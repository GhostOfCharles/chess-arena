"""Generate 20-FEN reference ground truth from PyTorch bot_700_900.pt for TS/ONNX parity."""

from __future__ import annotations

import json
import sys
from pathlib import Path

import chess
import torch

CHESS_BOT_DIR = Path(r"C:\Users\Charles\Coding\Chess PGN Extractor\chess-bot")
CHECKPOINT = CHESS_BOT_DIR / "checkpoints" / "bot_700_900.pt"
OUT_JSON = Path(__file__).resolve().parent / "parity_reference.json"

TEST_FENS = [
    # 1. Starting position (White)
    "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
    # 2. After 1. e4 (Black to move, double pawn push e3 ep square in python-chess)
    "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1",
    # 3. Sicilian Najdorf (Black to move, all castling)
    "rnbqkb1r/1p2pppp/p2p1n2/8/3NP3/2N5/PPP2PPP/R1BQKB1R w KQkq - 0 6",
    # 4. Legal en passant available for Black (dxc3)
    "rnbqkbnr/ppp1pppp/8/8/3pP3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 3",
    # 5. Legal en passant available for White (exd6)
    "rnbqkbnr/ppp1p1pp/8/3pPp2/8/8/PPPP1PPP/RNBQKBNR w KQkq d6 0 3",
    # 6. Partial castling rights (White K only, Black q only)
    "r3k2r/pppq1ppp/2npbn2/2b1p3/2B1P3/2NPBN2/PPPQ1PPP/R3K2R w Kq - 6 8",
    # 7. Black to move with partial castling (White Q, Black k)
    "r3k2r/pppq1ppp/2npbn2/2b1p3/2B1P3/2NPBN2/PPPQ1PPP/R3K2R b Qk - 7 8",
    # 8. No castling rights anywhere
    "4r1k1/pp3ppp/2p5/4P3/2P5/1P4P1/P4P1P/3R2K1 b - - 0 22",
    # 9. White pawn promotion position
    "3qk3/4P3/8/8/8/8/8/4K3 w - - 0 40",
    # 10. Black pawn promotion position
    "4k3/8/8/8/8/8/4p3/3QK3 b - - 0 40",
    # 11. White in check (legal replies: g3, Ke2)
    "rnb1kbnr/pppp1ppp/8/4p3/4P2q/5P2/PPPP2PP/RNBQKBNR w KQkq - 1 3",
    # 12. Black in check
    "r1bqkbnr/pppp1ppp/2n5/1B2p3/4P3/5N2/PPPP1PPP/RNBQK2R b KQkq - 3 3",
    # 13. Complex tactical middlegame (White)
    "r2q1rk1/1pp2ppp/p1np1n2/2b1p1B1/2B1P1b1/P1NP1N2/1PP2PPP/R2Q1RK1 w - - 0 10",
    # 14. Complex tactical middlegame (Black)
    "r1bq1rk1/pp2bppp/2n1pn2/2pp4/3P4/2NBPN2/PP3PPP/R1BQ1RK1 b - - 4 8",
    # 15. Queen+Rook endgame (White)
    "6k1/5ppp/8/3Q4/8/8/5PPP/3R2K1 w - - 0 35",
    # 16. Queen+Rook endgame (Black)
    "3r2k1/5ppp/8/8/3q4/8/5PPP/6K1 b - - 0 35",
    # 17. Knight fork / checks possible (Black)
    "r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4",
    # 18. King+Pawn endgame (White)
    "8/8/4k3/8/4P3/4K3/8/8 w - - 0 50",
    # 19. King+Pawn endgame (Black)
    "8/8/4k3/4p3/8/4K3/8/8 b - - 0 50",
    # 20. Castling through/out of check test (Black)
    "r3k2r/pppp1ppp/8/4Q3/8/8/PPPP1PPP/R3K2R b KQkq - 0 12",
]


def main() -> int:
    sys.path.insert(0, str(CHESS_BOT_DIR))
    from model import build_legal_move_mask, expand_boards_to_planes  # type: ignore
    from play import apply_aggression_bonus, load_bot_model  # type: ignore
    from preprocess import encode_board_state  # type: ignore

    device = torch.device("cpu")
    model, _, _ = load_bot_model(CHECKPOINT, device=device)

    records = []
    for fen in TEST_FENS:
        board = chess.Board(fen)
        arr, turn, castling, ep_file = encode_board_state(board)
        t_b = torch.from_numpy(arr).unsqueeze(0)
        t_t = torch.tensor([turn], dtype=torch.uint8)
        t_c = torch.tensor([castling], dtype=torch.uint8)
        t_ep = torch.tensor([ep_file], dtype=torch.uint8)

        with torch.no_grad():
            planes, _ = expand_boards_to_planes(t_b, t_t, t_c, t_ep)
            logits, value = model(planes)

        raw_logits = logits[0].float()
        legal_mask, idx_to_move = build_legal_move_mask(board)
        adjusted = apply_aggression_bonus(raw_logits, board, idx_to_move, aggression=0.3)
        masked_adjusted = adjusted.masked_fill(~legal_mask, float("-inf"))
        top1_idx = int(torch.argmax(masked_adjusted).item())

        records.append(
            {
                "fen": board.fen(en_passant="fen"),
                "planes": planes[0].flatten().tolist(),
                "legal_indices": sorted(idx_to_move.keys()),
                "raw_logits": raw_logits.tolist(),
                "adjusted_logits": adjusted.tolist(),
                "value": float(value[0].item()),
                "top1_idx": top1_idx,
                "top1_uci": idx_to_move[top1_idx].uci(),
            }
        )

    OUT_JSON.write_text(json.dumps(records), encoding="utf-8")
    print(f"Wrote {len(records)} reference FEN records -> {OUT_JSON}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
