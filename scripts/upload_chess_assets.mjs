/**
 * Upload quantized/FP32 chess ONNX models under `public/models/` to per-bot
 * Supabase Storage buckets (`chess-assets`, `chess-scholar`, `chess-trickster`)
 * so heavy binaries stay off GitHub & Vercel.
 *
 * Requires in `.env` or environment:
 *   NEXT_PUBLIC_SUPABASE_URL
 *   SUPABASE_SERVICE_ROLE_KEY
 *
 * Run: node scripts/upload_chess_assets.mjs
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

function loadEnvFile(filename) {
  const fullPath = path.join(ROOT, filename);
  if (!fs.existsSync(fullPath)) return;
  for (const line of fs.readFileSync(fullPath, "utf-8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) {
      process.env[key] = val;
    }
  }
}

loadEnvFile(".env");
loadEnvFile(".env.local");

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();

if (!supabaseUrl || !serviceRoleKey) {
  console.error(
    "Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in environment/.env."
  );
  console.error(
    "Add SUPABASE_SERVICE_ROLE_KEY temporarily to .env (or pass inline), or upload public/models/*.onnx manually in Supabase Dashboard -> Storage."
  );
  process.exit(1);
}

const MODELS = [
  {
    bucket: "chess-assets",
    localPath: path.join(ROOT, "public", "models", "chess-bot.onnx"),
    objectName: "chess-bot.onnx",
    envName: "NEXT_PUBLIC_CHESS_MODEL_URL",
  },
  {
    bucket: "chess-scholar",
    localPath: path.join(ROOT, "public", "models", "scholar-hershey.onnx"),
    objectName: "scholar-hershey.onnx",
    envName: "NEXT_PUBLIC_CHESS_SCHOLAR_MODEL_URL",
  },
  {
    bucket: "chess-trickster",
    localPath: path.join(ROOT, "public", "models", "trickster-hershey.onnx"),
    objectName: "trickster-hershey.onnx",
    envName: "NEXT_PUBLIC_CHESS_TRICKSTER_MODEL_URL",
  },
  {
    bucket: "chess-santa",
    localPath: path.join(ROOT, "public", "models", "santa-hershey.onnx"),
    objectName: "santa-hershey.onnx",
    envName: "NEXT_PUBLIC_CHESS_SANTA_MODEL_URL",
  },
];

const supabase = createClient(supabaseUrl, serviceRoleKey, {
  auth: { autoRefreshToken: false, persistSession: false },
});

async function main() {
  const { data: buckets, error: listError } = await supabase.storage.listBuckets();
  if (listError) throw listError;
  const existing = new Set((buckets ?? []).map((b) => b.name));

  for (const model of MODELS) {
    if (!fs.existsSync(model.localPath)) {
      console.warn(`Skipping missing ${model.localPath}`);
      continue;
    }

    if (!existing.has(model.bucket)) {
      const { error: createErr } = await supabase.storage.createBucket(
        model.bucket,
        { public: true }
      );
      if (createErr) throw createErr;
      existing.add(model.bucket);
      console.log(`Created public bucket '${model.bucket}'.`);
    }

    const fileBytes = fs.readFileSync(model.localPath);
    const { error: uploadErr } = await supabase.storage
      .from(model.bucket)
      .upload(model.objectName, fileBytes, {
        contentType: "application/octet-stream",
        cacheControl: "31536000",
        upsert: true,
      });

    if (uploadErr) throw uploadErr;

    const { data: pub } = supabase.storage
      .from(model.bucket)
      .getPublicUrl(model.objectName);
    console.log(`Uploaded ${model.bucket}/${model.objectName} successfully!`);
    console.log(`${model.envName}=${pub.publicUrl}`);
  }
}

main().catch((err) => {
  console.error("Upload failed:", err);
  process.exit(1);
});
