"""Export ChessResNet (.pt checkpoint) to a single self-contained FP32 ONNX file.

Usage:
  python scripts/export_chess_bot.py
  python scripts/export_chess_bot.py --checkpoint "C:\\Users\\Charles\\Coding\\Chess PGN Extractor\\chess-bot\\checkpoints\\bot_700_900.pt"
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

import numpy as np
import onnx
import onnxruntime as ort
import torch

DEFAULT_CHESS_BOT_DIR = Path(r"C:\Users\Charles\Coding\Chess PGN Extractor\chess-bot")
DEFAULT_CHECKPOINT = DEFAULT_CHESS_BOT_DIR / "checkpoints" / "bot_700_900.pt"
DEFAULT_OUT = Path(__file__).resolve().parent.parent / "public" / "models" / "chess-bot.onnx"


def export_model(
    checkpoint_path: Path, chess_bot_dir: Path, out_path: Path, quantize: bool = False
) -> None:
    if not checkpoint_path.exists():
        raise FileNotFoundError(f"Checkpoint not found: {checkpoint_path}")

    sys.path.insert(0, str(chess_bot_dir))
    from model import ChessResNet  # type: ignore

    device = torch.device("cpu")
    ckpt = torch.load(checkpoint_path, map_location=device, weights_only=False)
    cfg = ckpt.get("config", {})
    blocks = int(cfg.get("blocks", 6))
    channels = int(cfg.get("channels", 96))

    model = ChessResNet(blocks=blocks, channels=channels).to(device)
    model.load_state_dict(ckpt["model_state_dict"])
    model.eval()

    out_path.parent.mkdir(parents=True, exist_ok=True)
    dummy_input = torch.randn(1, 18, 8, 8, dtype=torch.float32, device=device)

    tmp_path = out_path.with_suffix(".tmp.onnx")
    export_kwargs = dict(
        export_params=True,
        opset_version=17,
        do_constant_folding=True,
        input_names=["board_planes"],
        output_names=["policy_logits", "value"],
        dynamic_axes={
            "board_planes": {0: "batch"},
            "policy_logits": {0: "batch"},
            "value": {0: "batch"},
        },
    )

    try:
        torch.onnx.export(model, dummy_input, str(tmp_path), dynamo=False, **export_kwargs)
    except TypeError:
        torch.onnx.export(model, dummy_input, str(tmp_path), **export_kwargs)

    # Ensure everything is embedded in a single .onnx file (no external .data sidecar)
    onnx_model = onnx.load(str(tmp_path), load_external_data=True)
    onnx.checker.check_model(onnx_model)
    onnx.save_model(onnx_model, str(out_path), save_as_external_data=False)

    # Clean up temporary export or external data files
    if tmp_path.exists():
        tmp_path.unlink()
    data_sidecar = Path(str(tmp_path) + ".data")
    if data_sidecar.exists():
        data_sidecar.unlink()

    # Verify numerical parity between PyTorch and exported ONNX
    with torch.no_grad():
        pt_logits, pt_value = model(dummy_input)
        pt_logits_np = pt_logits.numpy()
        pt_value_np = pt_value.numpy()

    session = ort.InferenceSession(str(out_path), providers=["CPUExecutionProvider"])
    ort_logits, ort_value = session.run(None, {"board_planes": dummy_input.numpy()})

    max_logit_diff = float(np.max(np.abs(pt_logits_np - ort_logits)))
    max_value_diff = float(np.max(np.abs(pt_value_np - ort_value)))
    size_mb = out_path.stat().st_size / (1024 * 1024)

    print(
        f"Exported ChessResNet(blocks={blocks}, channels={channels}) -> {out_path} "
        f"({size_mb:.2f} MB)"
    )
    print(f"Verification diff | policy_logits={max_logit_diff:.2e} | value={max_value_diff:.2e}")
    if max_logit_diff > 1e-4 or max_value_diff > 1e-4:
        raise RuntimeError("ONNX export numerical verification exceeded tolerance 1e-4!")

    if quantize:
        from onnxruntime.quantization import QuantType, quantize_dynamic

        fp32_tmp = out_path.with_suffix(".fp32.onnx")
        out_path.replace(fp32_tmp)
        try:
            quantize_dynamic(str(fp32_tmp), str(out_path), weight_type=QuantType.QUInt8)
        finally:
            if fp32_tmp.exists():
                fp32_tmp.unlink()

        q_session = ort.InferenceSession(str(out_path), providers=["CPUExecutionProvider"])
        q_logits, q_value = q_session.run(None, {"board_planes": dummy_input.numpy()})
        q_val_diff = float(np.max(np.abs(pt_value_np - q_value)))
        q_top1_match = int(np.argmax(pt_logits_np) == np.argmax(q_logits))
        q_size_mb = out_path.stat().st_size / (1024 * 1024)
        print(
            f"Quantized INT8 -> {out_path} ({q_size_mb:.2f} MB) | "
            f"dummy top1_match={q_top1_match} | value_diff={q_val_diff:.4f}"
        )


def main() -> int:
    parser = argparse.ArgumentParser(description="Export trained chess-bot checkpoint to ONNX.")
    parser.add_argument("--checkpoint", type=Path, default=DEFAULT_CHECKPOINT)
    parser.add_argument("--chess-bot-dir", type=Path, default=DEFAULT_CHESS_BOT_DIR)
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT)
    parser.add_argument("--quantize", action="store_true", help="Apply QUInt8 dynamic quantization.")
    args = parser.parse_args()
    export_model(args.checkpoint, args.chess_bot_dir, args.out, quantize=args.quantize)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
