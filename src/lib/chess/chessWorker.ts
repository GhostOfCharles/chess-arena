/// <reference lib="webworker" />

import { Chess } from "chess.js";
import * as ort from "onnxruntime-web/wasm";
import {
  CHESS_BOT_CONFIG,
  type ChessBotId,
  getChessBotProfile,
} from "./config";
import {
  isClearChoice,
  applyAggressionBonus,
  buildLegalMoveMask,
  encodeBoardToPlanes,
  sampleMove,
} from "./encoding";
import {
  applySafetyMask,
  findMateInOne,
  lookupTrapBookMove,
} from "./guards";
import {
  type MartianHersheyAssets,
  type PrimeHersheyBook,
  type PrimeHersheySessions,
  selectMartianHersheyMove,
  selectPrimeHersheyMove,
  selectSantaMove,
} from "./hersheyBots";

export type WorkerRequest =
  | { type: "preload"; botId?: ChessBotId }
  | {
      type: "move";
      requestId: number;
      fen: string;
      botId?: ChessBotId;
      moveHistory?: string[];
    };

export type WorkerResponse =
  | { type: "status"; status: "loading" | "ready" | "thinking" }
  | {
      type: "move";
      requestId: number;
      uci: string;
      san: string;
      value: number;
      /** The engine strongly preferred this move over every alternative. */
      clear?: boolean;
    }
  | { type: "error"; requestId?: number; message: string };

const sessionPromises = new Map<ChessBotId, Promise<ort.InferenceSession>>();
let primeHersheySessionsPromise: Promise<PrimeHersheySessions> | null = null;
let martianHersheyAssetsPromise: Promise<MartianHersheyAssets> | null = null;
let wasmConfigured = false;

function ensureWasmConfigured(origin: string): void {
  if (!wasmConfigured) {
    wasmConfigured = true;
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.wasmPaths = {
      wasm: resolveAssetUrl(CHESS_BOT_CONFIG.wasmUrl, origin),
    };
  }
}

async function fetchJsonWithFallback<T>(urls: string[]): Promise<T | null> {
  for (const url of urls) {
    try {
      const res = await fetch(url);
      if (!res.ok) continue;
      return (await res.json()) as T;
    } catch {
      // Try next fallback URL
    }
  }
  return null;
}

async function getPrimeHersheySessions(): Promise<PrimeHersheySessions> {
  if (primeHersheySessionsPromise) {
    return primeHersheySessionsPromise;
  }

  self.postMessage({ type: "status", status: "loading" } satisfies WorkerResponse);
  const origin = self.location.origin;
  ensureWasmConfigured(origin);

  const profile = getChessBotProfile("prime-hershey");
  const baseUrls = [resolveAssetUrl(profile.modelUrl, origin)];
  if (profile.fallbackModelUrl && !baseUrls.includes(profile.fallbackModelUrl)) {
    baseUrls.push(profile.fallbackModelUrl);
  }

  const styleUrls = [
    resolveAssetUrl(
      profile.styleModelUrl ?? "/models/prime-hershey-style.onnx",
      origin
    ),
  ];
  if (
    profile.fallbackStyleModelUrl &&
    !styleUrls.includes(profile.fallbackStyleModelUrl)
  ) {
    styleUrls.push(profile.fallbackStyleModelUrl);
  }

  const bookUrls = [
    resolveAssetUrl(
      profile.bookUrl ?? "/models/prime-hershey-book.json",
      origin
    ),
  ];
  if (profile.fallbackBookUrl && !bookUrls.includes(profile.fallbackBookUrl)) {
    bookUrls.push(profile.fallbackBookUrl);
  }

  primeHersheySessionsPromise = (async () => {
    const [baseBuf, styleBuf, bookData] = await Promise.all([
      fetchModelBuffer(baseUrls),
      fetchModelBuffer(styleUrls),
      fetchJsonWithFallback<PrimeHersheyBook>(bookUrls),
    ]);

    const baseSession = await ort.InferenceSession.create(
      new Uint8Array(baseBuf),
      { executionProviders: ["wasm"] }
    );
    const styleSession = await ort.InferenceSession.create(
      new Uint8Array(styleBuf),
      { executionProviders: ["wasm"] }
    );

    self.postMessage({ type: "status", status: "ready" } satisfies WorkerResponse);
    return {
      baseSession,
      styleSession,
      book: bookData ?? {},
    };
  })().catch((err) => {
    primeHersheySessionsPromise = null;
    throw err;
  });

  return primeHersheySessionsPromise;
}

async function fetchOptionalBuffer(urls: string[]): Promise<Uint8Array | null> {
  for (const url of urls) {
    try {
      const res = await fetch(url);
      if (!res.ok) continue;
      return new Uint8Array(await res.arrayBuffer());
    } catch {
      // Try next fallback URL
    }
  }
  return null;
}

async function getMartianHersheyAssets(): Promise<MartianHersheyAssets> {
  if (martianHersheyAssetsPromise) {
    return martianHersheyAssetsPromise;
  }

  self.postMessage({ type: "status", status: "loading" } satisfies WorkerResponse);
  const origin = self.location.origin;
  ensureWasmConfigured(origin);

  const profile = getChessBotProfile("martian-hershey");
  const modelUrls = [resolveAssetUrl(profile.modelUrl, origin)];
  if (profile.fallbackModelUrl && !modelUrls.includes(profile.fallbackModelUrl)) {
    modelUrls.push(profile.fallbackModelUrl);
  }

  const bookUrls = [
    resolveAssetUrl(
      profile.bookUrl ?? "/models/martian-hershey-book.bin",
      origin
    ),
  ];
  if (profile.fallbackBookUrl && !bookUrls.includes(profile.fallbackBookUrl)) {
    bookUrls.push(profile.fallbackBookUrl);
  }

  martianHersheyAssetsPromise = (async () => {
    const [modelBuf, bookBuf] = await Promise.all([
      fetchModelBuffer(modelUrls),
      fetchOptionalBuffer(bookUrls),
    ]);

    const session = await ort.InferenceSession.create(
      new Uint8Array(modelBuf),
      { executionProviders: ["wasm"] }
    );

    self.postMessage({ type: "status", status: "ready" } satisfies WorkerResponse);
    return {
      session,
      book: bookBuf,
    };
  })().catch((err) => {
    martianHersheyAssetsPromise = null;
    throw err;
  });

  return martianHersheyAssetsPromise;
}

function resolveAssetUrl(urlOrPath: string, origin: string): string {
  if (/^https?:\/\//i.test(urlOrPath)) {
    return urlOrPath;
  }
  const normalized = urlOrPath.startsWith("/") ? urlOrPath : `/${urlOrPath}`;
  return `${origin}${normalized}`;
}

async function fetchModelBuffer(urls: string[]): Promise<ArrayBuffer> {
  let lastError: Error | null = null;
  for (const url of urls) {
    try {
      const res = await fetch(url);
      if (!res.ok) {
        lastError = new Error(`Failed to fetch model (${res.status} ${res.statusText})`);
        continue;
      }
      return await res.arrayBuffer();
    } catch (err) {
      lastError =
        err instanceof Error ? err : new Error("Network error while fetching ONNX model");
    }
  }
  throw lastError ?? new Error("Failed to fetch ONNX model");
}

async function getSession(botId: ChessBotId): Promise<ort.InferenceSession> {
  const existing = sessionPromises.get(botId);
  if (existing) {
    return existing;
  }

  self.postMessage({ type: "status", status: "loading" } satisfies WorkerResponse);
  const origin = self.location.origin;
  ensureWasmConfigured(origin);

  const profile = getChessBotProfile(botId);
  const candidates = [resolveAssetUrl(profile.modelUrl, origin)];
  if (
    profile.fallbackModelUrl &&
    !candidates.includes(profile.fallbackModelUrl)
  ) {
    candidates.push(profile.fallbackModelUrl);
  }

  const promise = fetchModelBuffer(candidates)
    .then((buf) =>
      ort.InferenceSession.create(new Uint8Array(buf), {
        executionProviders: ["wasm"],
      })
    )
    .then((sess) => {
      self.postMessage({ type: "status", status: "ready" } satisfies WorkerResponse);
      return sess;
    })
    .catch((err) => {
      sessionPromises.delete(botId);
      throw err;
    });

  sessionPromises.set(botId, promise);
  return promise;
}

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;
  const botId: ChessBotId = msg.botId ?? "hershey-800";

  if (msg.type === "preload") {
    try {
      const profile = getChessBotProfile(botId);
      if (profile.engineType === "prime-hershey") {
        await getPrimeHersheySessions();
      } else if (profile.engineType === "martian-hershey") {
        await getMartianHersheyAssets();
      } else {
        await getSession(botId);
      }
    } catch (err) {
      sessionPromises.delete(botId);
      if (botId === "prime-hershey") {
        primeHersheySessionsPromise = null;
      } else if (botId === "martian-hershey") {
        martianHersheyAssetsPromise = null;
      }
      self.postMessage({
        type: "error",
        message: err instanceof Error ? err.message : "Failed to load ONNX model",
      } satisfies WorkerResponse);
    }
    return;
  }

  if (msg.type === "move") {
    try {
      const profile = getChessBotProfile(botId);

      if (profile.engineType === "prime-hershey") {
        const sessions = await getPrimeHersheySessions();
        self.postMessage({
          type: "status",
          status: "thinking",
        } satisfies WorkerResponse);
        const result = await selectPrimeHersheyMove(
          sessions,
          msg.fen,
          msg.moveHistory
        );
        self.postMessage({
          type: "move",
          requestId: msg.requestId,
          uci: result.uci,
          san: result.san,
          value: result.value,
          clear: result.clear,
        } satisfies WorkerResponse);
        return;
      }

      if (profile.engineType === "santa") {
        const session = await getSession(botId);
        self.postMessage({
          type: "status",
          status: "thinking",
        } satisfies WorkerResponse);
        const result = await selectSantaMove(
          session,
          msg.fen,
          msg.moveHistory,
          profile.temperature
        );
        self.postMessage({
          type: "move",
          requestId: msg.requestId,
          uci: result.uci,
          san: result.san,
          value: result.value,
          clear: result.clear,
        } satisfies WorkerResponse);
        return;
      }

      if (profile.engineType === "martian-hershey") {
        const assets = await getMartianHersheyAssets();
        self.postMessage({
          type: "status",
          status: "thinking",
        } satisfies WorkerResponse);
        const result = await selectMartianHersheyMove(
          assets,
          msg.fen,
          msg.moveHistory
        );
        self.postMessage({
          type: "move",
          requestId: msg.requestId,
          uci: result.uci,
          san: result.san,
          value: result.value,
          clear: result.clear,
        } satisfies WorkerResponse);
        return;
      }

      const chess = new Chess(msg.fen);

      const trapHit = lookupTrapBookMove(chess, profile.trapBook);
      if (trapHit) {
        self.postMessage({
          type: "status",
          status: "thinking",
        } satisfies WorkerResponse);
        const uci = `${trapHit.move.from}${trapHit.move.to}${trapHit.move.promotion ?? ""}`;
        self.postMessage({
          type: "move",
          requestId: msg.requestId,
          uci,
          san: trapHit.move.san,
          value: 0.0,
        } satisfies WorkerResponse);
        return;
      }

      if (profile.safe) {
        const mateMove = findMateInOne(chess);
        if (mateMove) {
          self.postMessage({
            type: "status",
            status: "thinking",
          } satisfies WorkerResponse);
          const uci = `${mateMove.from}${mateMove.to}${mateMove.promotion ?? ""}`;
          self.postMessage({
            type: "move",
            requestId: msg.requestId,
            uci,
            san: mateMove.san,
            value: 1.0,
          } satisfies WorkerResponse);
          return;
        }
      }

      const session = await getSession(botId);
      self.postMessage({
        type: "status",
        status: "thinking",
      } satisfies WorkerResponse);

      const planes = encodeBoardToPlanes(chess);
      const inputTensor = new ort.Tensor("float32", planes, [1, 18, 8, 8]);

      console.log("[chessWorker] inference input", {
        botId,
        safe: profile.safe,
        dims: inputTensor.dims,
        type: inputTensor.type,
        outputNames: session.outputNames,
      });

      const outputs = await session.run({ board_planes: inputTensor });
      const logitsData = outputs.policy_logits.data as Float32Array;
      const valueData = outputs.value.data as Float32Array;

      let logitMin = Infinity;
      let logitMax = -Infinity;
      let logitSum = 0;
      for (let i = 0; i < logitsData.length; i++) {
        const v = logitsData[i];
        if (v < logitMin) logitMin = v;
        if (v > logitMax) logitMax = v;
        logitSum += v;
      }
      console.log("[chessWorker] inference output", {
        botId,
        policyShape: outputs.policy_logits.dims,
        logitMin: Number(logitMin.toFixed(4)),
        logitMax: Number(logitMax.toFixed(4)),
        logitSum: Number(logitSum.toFixed(4)),
        value: Number(valueData[0] ?? 0),
      });

      const { mask: legalMask, idxToMove } = buildLegalMoveMask(chess);
      const adjustedLogits = applyAggressionBonus(
        logitsData,
        chess,
        idxToMove,
        CHESS_BOT_CONFIG.aggression
      );
      const effectiveMask = profile.safe
        ? applySafetyMask(chess, legalMask, idxToMove)
        : legalMask;
      if (profile.safe) {
        let legalCount = 0;
        let safeCount = 0;
        for (let i = 0; i < legalMask.length; i++) {
          if (legalMask[i] === 1) legalCount++;
          if (effectiveMask[i] === 1) safeCount++;
        }
        console.log("[chessWorker] applySafetyMask", {
          botId,
          legalCount,
          safeCount,
        });
      }

      let finalLogits = adjustedLogits;
      let finalMask = effectiveMask;

      if (profile.safe) {
        const candidateIndices: number[] = [];
        for (let i = 0; i < effectiveMask.length; i++) {
          if (effectiveMask[i] === 1) candidateIndices.push(i);
        }
        candidateIndices.sort((a, b) => adjustedLogits[b] - adjustedLogits[a]);
        const topK = candidateIndices.slice(0, 5);

        if (topK.length > 1) {
          const PLANE_SIZE = 18 * 8 * 8;
          const evalJobs: Array<{ candIdx: number; planes: Float32Array }> = [];
          const immediateValues = new Map<number, number>();

          for (const candIdx of topK) {
            const candMove = idxToMove.get(candIdx);
            if (!candMove) continue;
            chess.move(candMove);
            if (chess.isCheckmate()) {
              immediateValues.set(candIdx, 1.0);
            } else if (chess.isDraw()) {
              immediateValues.set(candIdx, 0.0);
            } else {
              evalJobs.push({ candIdx, planes: encodeBoardToPlanes(chess) });
            }
            chess.undo();
          }

          if (evalJobs.length > 0) {
            const batchPlanes = new Float32Array(evalJobs.length * PLANE_SIZE);
            for (let j = 0; j < evalJobs.length; j++) {
              batchPlanes.set(evalJobs[j].planes, j * PLANE_SIZE);
            }

            let childValues: Float32Array;
            try {
              const batchTensor = new ort.Tensor(
                "float32",
                batchPlanes,
                [evalJobs.length, 18, 8, 8]
              );
              const batchOut = await session.run({ board_planes: batchTensor });
              childValues = batchOut.value.data as Float32Array;
            } catch {
              // Fallback if ONNX graph has a fixed batch size of 1
              childValues = new Float32Array(evalJobs.length);
              for (let j = 0; j < evalJobs.length; j++) {
                const singleTensor = new ort.Tensor(
                  "float32",
                  evalJobs[j].planes,
                  [1, 18, 8, 8]
                );
                const singleOut = await session.run({ board_planes: singleTensor });
                childValues[j] = Number((singleOut.value.data as Float32Array)[0] ?? 0);
              }
            }

            for (let j = 0; j < evalJobs.length; j++) {
              // Child position is from opponent's STM perspective; negate for bot
              immediateValues.set(evalJobs[j].candIdx, -Number(childValues[j] ?? 0));
            }
          }

          const rerankedLogits = new Float32Array(adjustedLogits);
          const topKMask = new Uint8Array(effectiveMask.length);
          for (const candIdx of topK) {
            topKMask[candIdx] = 1;
            const ourVal = immediateValues.get(candIdx) ?? 0;
            const heavyPenalty = ourVal < -0.35 ? -6.0 : 0.0;
            rerankedLogits[candIdx] =
              adjustedLogits[candIdx] + ourVal * 2.5 + heavyPenalty;
          }
          finalLogits = rerankedLogits;
          finalMask = topKMask;
        }
      }

      const { chosenIdx } = sampleMove(
        finalLogits,
        finalMask,
        profile.temperature
      );

      const weights: number[] = [];
      let chosenWeight = 0;
      for (let i = 0; i < finalMask.length; i++) {
        if (finalMask[i] !== 1) continue;
        const weight = Math.exp(finalLogits[i]);
        weights.push(weight);
        if (i === chosenIdx) chosenWeight = weight;
      }

      const chosenMove = idxToMove.get(chosenIdx);
      if (!chosenMove) {
        throw new Error(`Sampled invalid move index: ${chosenIdx}`);
      }

      const uci = `${chosenMove.from}${chosenMove.to}${chosenMove.promotion ?? ""}`;
      self.postMessage({
        type: "move",
        requestId: msg.requestId,
        uci,
        san: chosenMove.san,
        value: Number(valueData[0] ?? 0),
        clear: isClearChoice(weights, chosenWeight),
      } satisfies WorkerResponse);
    } catch (err) {
      self.postMessage({
        type: "error",
        requestId: msg.requestId,
        message: err instanceof Error ? err.message : "Failed to compute bot move",
      } satisfies WorkerResponse);
    }
  }
};
