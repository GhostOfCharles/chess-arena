/**
 * 20-FEN Parity Test: compares Python PyTorch (scripts/parity_reference.json)
 * against TypeScript encoding + onnxruntime-web WASM inference.
 *
 * Run via: npx tsx scripts/parity_test.mjs (or node after transpiling / using tsx)
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Chess } from "chess.js";
import * as ort from "onnxruntime-web";
import {
  applyAggressionBonus,
  buildLegalMoveMask,
  encodeBoardToPlanes,
  sampleMove,
} from "../src/lib/chess/encoding.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REF_PATH = path.join(__dirname, "parity_reference.json");
const MODEL_PATH = path.join(__dirname, "..", "public", "models", "chess-bot.onnx");
const IS_QUANTIZED = process.argv.includes("--quantized");

async function main() {
  if (!fs.existsSync(REF_PATH)) {
    throw new Error(`Missing ${REF_PATH}. Run python scripts/parity_generate.py first.`);
  }
  const records = JSON.parse(fs.readFileSync(REF_PATH, "utf-8"));
  const modelBytes = fs.readFileSync(MODEL_PATH);
  const session = await ort.InferenceSession.create(modelBytes, {
    executionProviders: ["wasm"],
  });

  let maxPlaneDiff = 0;
  let maxRawDiff = 0;
  let maxAdjDiff = 0;
  let maxValDiff = 0;
  let top1Matches = 0;

  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    const chess = new Chess(rec.fen);

    // 1. Input planes parity
    const planes = encodeBoardToPlanes(chess);
    for (let j = 0; j < planes.length; j++) {
      const d = Math.abs(planes[j] - rec.planes[j]);
      if (d > 0) {
        const plane = Math.floor(j / 64);
        const sq = j % 64;
        console.error(`Mismatch FEN #${i + 1} (${rec.fen}) plane=${plane} sq=${sq} TS=${planes[j]} Py=${rec.planes[j]}`);
      }
      if (d > maxPlaneDiff) maxPlaneDiff = d;
    }

    // 2. Legal move mask parity
    const { mask, idxToMove } = buildLegalMoveMask(chess);
    const tsLegal = [...idxToMove.keys()].sort((a, b) => a - b);
    if (JSON.stringify(tsLegal) !== JSON.stringify(rec.legal_indices)) {
      throw new Error(`Legal move mask mismatch on FEN #${i + 1}: ${rec.fen}`);
    }

    // 3. ONNX inference parity
    const inputTensor = new ort.Tensor("float32", planes, [1, 18, 8, 8]);
    const outputs = await session.run({ board_planes: inputTensor });
    const rawLogits = outputs.policy_logits.data;
    const val = Number(outputs.value.data[0]);

    for (let j = 0; j < rawLogits.length; j++) {
      const d = Math.abs(rawLogits[j] - rec.raw_logits[j]);
      if (d > maxRawDiff) maxRawDiff = d;
    }
    const vDiff = Math.abs(val - rec.value);
    if (vDiff > maxValDiff) maxValDiff = vDiff;

    // 4. Aggression-adjusted logits & argmax parity
    const adjusted = applyAggressionBonus(rawLogits, chess, idxToMove, 0.3);
    for (let j = 0; j < adjusted.length; j++) {
      const d = Math.abs(adjusted[j] - rec.adjusted_logits[j]);
      if (!IS_QUANTIZED && d > 1e-4) {
        const mv = idxToMove.get(j);
        console.error(
          `Adj diff FEN #${i + 1} (${rec.fen}) idx=${j} move=${mv?.san} TS=${adjusted[j]} Py=${rec.adjusted_logits[j]} rawDiff=${Math.abs(rawLogits[j] - rec.raw_logits[j])}`
        );
      }
      if (d > maxAdjDiff) maxAdjDiff = d;
    }

    const { chosenIdx } = sampleMove(adjusted, mask, 0.0);
    if (chosenIdx === rec.top1_idx) {
      top1Matches++;
    } else {
      throw new Error(
        `Top-1 mismatch on FEN #${i + 1} (${rec.fen}): TS=${chosenIdx} vs PyTorch=${rec.top1_idx}`
      );
    }

    // 5. Verify temperature=0.8 sampling only picks legal moves
    const { chosenIdx: sampledIdx } = sampleMove(adjusted, mask, 0.8);
    if (!idxToMove.has(sampledIdx)) {
      throw new Error(`Sampled illegal move on FEN #${i + 1}`);
    }
  }

  console.log(`Parity test PASSED across ${records.length}/${records.length} FENs!`);
  console.log(`  maxPlaneDiff    = ${maxPlaneDiff.toExponential(2)}`);
  console.log(`  maxRawLogitDiff = ${maxRawDiff.toExponential(2)}`);
  console.log(`  maxAdjLogitDiff = ${maxAdjDiff.toExponential(2)}`);
  console.log(`  maxValueDiff    = ${maxValDiff.toExponential(2)}`);
  console.log(`  top1Matches     = ${top1Matches}/${records.length}`);

  const maxAllowedAdjDiff = IS_QUANTIZED ? 1.0 : 1e-4;
  if (maxPlaneDiff > 0 || maxAdjDiff > maxAllowedAdjDiff || maxValDiff > 0.05) {
    throw new Error("Parity diff exceeded threshold!");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
