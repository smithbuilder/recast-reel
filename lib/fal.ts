import { createHmac, timingSafeEqual } from "node:crypto";
import { authSecret, isProduction } from "./config";
import { cueCredential, HttpError } from "./cue";
import { mp4Duration } from "./mp4";

/** fal.ai backend: MiniMax H3 for generation, H3 Max Recast for swaps.
 * Everything goes through fal's queue API (submit → poll → fetch result). */
const QUEUE = process.env.FAL_QUEUE_URL || "https://queue.fal.run";
const REST = process.env.FAL_REST_URL || "https://rest.fal.ai";

export const FAL_MODELS = {
  generate: process.env.FAL_GENERATE_MODEL || "minimax/h3/reference-to-video",
  swap: process.env.FAL_SWAP_MODEL || "minimax/h3-max/recast",
} as const;

export function falKey() {
  const key = cueCredential.getStore()?.key ?? process.env.FAL_KEY;
  if (!key)
    throw new HttpError(
      isProduction
        ? "Video creation is temporarily unavailable."
        : "Add your fal.ai key as FAL_KEY (env or .env.local), then restart.",
      503,
    );
  return key;
}

/** Hosts fal returns for queue status/results, uploads and finished media. */
export function isFalHost(raw: unknown) {
  if (typeof raw !== "string") return false;
  const url = URL.parse(raw);
  if (!url || url.protocol !== "https:" || url.username || url.password) return false;
  const host = url.hostname;
  return ["fal.run", "fal.ai", "fal.media"].some((root) => host === root || host.endsWith("." + root)) ||
    host === "storage.googleapis.com";
}

function falError(status: number, body: unknown) {
  const detail = (body as { detail?: unknown })?.detail;
  const text = typeof detail === "string"
    ? detail
    : Array.isArray(detail)
      ? detail.map((d) => (d as { msg?: string })?.msg).filter(Boolean).join("; ")
      : "";
  if (/exhausted balance|locked/i.test(text))
    return new HttpError("Your fal.ai account is out of credit. Top up at fal.ai/dashboard/billing.", 402, "https://fal.ai/dashboard/billing");
  if (status === 401 || status === 403)
    return new HttpError("fal.ai rejected the API key. Check FAL_KEY.", 403);
  if (status === 422)
    return new HttpError((text || "fal.ai could not use these inputs.").slice(0, 500), 422);
  if (status === 429) return new HttpError("fal.ai is busy right now. Please retry shortly.", 429);
  return new HttpError((text || "fal.ai could not complete the request.").slice(0, 500), status >= 500 ? 502 : status);
}

async function falFetch(url: string, init: RequestInit = {}) {
  if (!isFalHost(url)) throw new HttpError("Refusing to call a non-fal host.", 502);
  const response = await fetch(url, {
    ...init,
    cache: "no-store",
    headers: { Authorization: `Key ${falKey()}`, ...init.headers },
    signal: init.signal ?? AbortSignal.timeout(120000),
  });
  if (!response.ok) throw falError(response.status, await response.json().catch(() => ({})));
  return response;
}

// ── Pricing (USD, from fal's model pages, 2026-11) ─────────────────────────
// H3 reference-to-video, 768P: $0.06/s; first 5 reference images free.
// H3 Max Recast, 768P: $0.085/s of output (5 s minimum) plus $0.022 per 1,000
// input video tokens after the first 4,096 (≈6,750 tokens per input second).
export function estimateCents(kind: "generate" | "swap", seconds: number, references = 0) {
  const usd = kind === "generate"
    ? seconds * 0.06 + Math.max(0, references - 5) * 0.08
    : Math.max(5, seconds) * 0.085 + (Math.max(0, seconds * 6750 - 4096) / 1000) * 0.022;
  return Math.ceil(usd * 100 - 1e-6);
}

// ── Queue ──────────────────────────────────────────────────────────────────
export type FalTask = {
  id: string;
  status: string;
  processing_state?: "waiting_to_start" | "processing";
  queue?: { position?: number };
  progress?: { stage?: string; message?: string };
  message?: string;
  outputs?: { mime: string; url: string }[];
  fal: { endpoint: string; status_url: string; response_url: string; cancel_url?: string };
};

export async function falSubmit(endpoint: string, input: Record<string, unknown>): Promise<FalTask> {
  const submitted = (await (await falFetch(`${QUEUE}/${endpoint}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  })).json()) as { request_id?: string; status_url?: string; response_url?: string; cancel_url?: string };
  if (!submitted.request_id || !isFalHost(submitted.status_url) || !isFalHost(submitted.response_url))
    throw new HttpError("fal.ai returned an unexpected queue response.", 502);
  return {
    id: submitted.request_id,
    status: "queued",
    processing_state: "waiting_to_start",
    fal: {
      endpoint,
      status_url: submitted.status_url!,
      response_url: submitted.response_url!,
      cancel_url: isFalHost(submitted.cancel_url) ? submitted.cancel_url : undefined,
    },
  };
}

/** Poll fal and return the task in the shape the studio already understands. */
export async function falRefresh(task: FalTask): Promise<FalTask> {
  const state = (await (await falFetch(task.fal.status_url)).json()) as {
    status?: string; queue_position?: number; error?: string | null;
  };
  if (state.status === "IN_QUEUE")
    return { ...task, status: "queued", processing_state: "waiting_to_start", queue: { position: (state.queue_position ?? 0) + 1 } };
  if (state.status === "IN_PROGRESS")
    return { ...task, status: "running", processing_state: "processing", queue: undefined, progress: { stage: "creating" } };
  if (state.status !== "COMPLETED") return task;
  if (state.error) return { ...task, status: "failed", message: String(state.error).slice(0, 500) };
  const response = await fetch(task.fal.response_url, {
    headers: { Authorization: `Key ${falKey()}` },
    cache: "no-store",
    signal: AbortSignal.timeout(60000),
  });
  const result = (await response.json().catch(() => ({}))) as { video?: { url?: string; content_type?: string }; detail?: unknown };
  if (!response.ok || !isFalHost(result.video?.url)) {
    const reason = falError(response.status || 500, result).message;
    return { ...task, status: "failed", processing_state: undefined, message: reason };
  }
  return {
    ...task,
    status: "succeeded",
    processing_state: undefined,
    progress: undefined,
    queue: undefined,
    outputs: [{ mime: result.video!.content_type || "video/mp4", url: result.video!.url! }],
  };
}

// ── Uploads ────────────────────────────────────────────────────────────────
// The browser PUTs bytes to this app; the server streams them to fal storage.
// That avoids depending on fal storage CORS and keeps the key server-side.
export async function falInitiateUpload(name: string, mime: string) {
  const result = (await (await falFetch(`${REST}/storage/upload/initiate?storage_type=fal-cdn-v3`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content_type: mime, file_name: name }),
  })).json()) as { upload_url?: string; file_url?: string };
  if (!isFalHost(result.upload_url) || !isFalHost(result.file_url))
    throw new HttpError("fal.ai storage returned an unsupported upload URL.", 502);
  return { uploadUrl: result.upload_url!, fileUrl: result.file_url! };
}

const sign = (value: string) =>
  createHmac("sha256", authSecret() || "missing").update("fal-put\n" + value).digest("base64url");
export const signTarget = (target: string, mime: string) => sign(JSON.stringify([target, mime]));
export function verifyTarget(target: string, mime: string, token: string) {
  const a = Buffer.from(token), b = Buffer.from(signTarget(target, mime));
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function falPut(target: string, mime: string, body: ReadableStream<Uint8Array> | null, length: string | null) {
  if (!isFalHost(target) || !body) throw new HttpError("Upload target is invalid.", 400);
  const response = await fetch(target, {
    method: "PUT",
    headers: { "Content-Type": mime, ...(length ? { "Content-Length": length } : {}) },
    body,
    // Node needs this to stream a request body.
    duplex: "half",
    signal: AbortSignal.timeout(10 * 60000),
  } as RequestInit);
  if (!response.ok) throw new HttpError("fal.ai storage rejected the upload. Try again.", 502);
}

/** Read an uploaded MP4's length from fal's CDN, by range requests when the
 * CDN supports them and by downloading (uploads are capped) when not. */
export async function falVideoSeconds(fileUrl: string): Promise<number> {
  if (!isFalHost(fileUrl)) throw new HttpError("Unknown media host.", 422);
  const get = (headers: Record<string, string> = {}) =>
    fetch(fileUrl, { headers, cache: "no-store", signal: AbortSignal.timeout(60000) });
  const fail = () => new HttpError("Could not read the video length. Upload an MP4 or MOV file.", 422);
  const head = await get({ Range: "bytes=0-15" });
  if (head.status === 200) {
    const seconds = mp4Duration(new Uint8Array(await head.arrayBuffer()));
    if (seconds && Number.isFinite(seconds)) return seconds;
    throw fail();
  }
  if (head.status !== 206) throw fail();
  const total = Number(head.headers.get("content-range")?.split("/")[1]);
  if (!Number.isFinite(total) || total <= 0) throw fail();
  const range = async (start: number, end: number) => {
    const response = await get({ Range: `bytes=${start}-${end}` });
    if (response.status !== 206) throw fail();
    return new Uint8Array(await response.arrayBuffer());
  };
  let first: Uint8Array | null = new Uint8Array(await head.arrayBuffer());
  let at = 0;
  for (let hops = 0; hops < 64 && at + 8 <= total; hops++) {
    const bytes: Uint8Array = first ?? (await range(at, Math.min(at + 15, total - 1)));
    first = null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let size = view.getUint32(0);
    if (size === 1) size = Number(view.getBigUint64(8));
    else if (size === 0) size = total - at;
    const name = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
    if (size < 8) break;
    if (name === "moov") {
      if (size > 64 * 1024 * 1024) break;
      const seconds = mp4Duration(await range(at, at + size - 1));
      if (seconds && Number.isFinite(seconds)) return seconds;
      break;
    }
    at += size;
  }
  throw fail();
}

/** Stream a finished output from fal's CDN, passing Range through. */
export async function falOutput(url: string, range: string | null) {
  if (!isFalHost(url)) throw new HttpError("Unknown output host.", 502);
  const response = await fetch(url, {
    headers: range ? { Range: range } : {},
    cache: "no-store",
    signal: AbortSignal.timeout(120000),
  });
  if (!response.ok) throw new HttpError("This video has expired or is unavailable.", 404);
  return response;
}
