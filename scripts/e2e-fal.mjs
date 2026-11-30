#!/usr/bin/env node
// End-to-end check of the fal backend through the app's own API, the same
// calls the studio makes. SPENDS MONEY on the fal key the server runs with:
// one 5 s H3 generation (~$0.30) and one 5 s recast of it (~$1.08).
//
// Usage: node scripts/e2e-fal.mjs <character.png> <out-dir> [base-url]
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { randomUUID } from "node:crypto";

const [character, outDir, base = "http://127.0.0.1:3000"] = process.argv.slice(2);
if (!character || !outDir) {
  console.error("usage: node scripts/e2e-fal.mjs <character.png> <out-dir> [base-url]");
  process.exit(2);
}
const headers = { Origin: base, "Content-Type": "application/json" };

async function api(path, body, extra = {}) {
  const response = await fetch(`${base}/api/swap/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...headers, ...extra },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${path} → ${response.status}: ${data.message ?? JSON.stringify(data)}`);
  return data;
}

async function upload(file, mime, kind) {
  const bytes = await readFile(file);
  const reservation = await api("uploads", { name: basename(file), mime, size: bytes.length });
  const put = await fetch(new URL(reservation.uploadUrl, base), { method: "PUT", headers: { Origin: base, "Content-Type": mime }, body: bytes });
  if (!put.ok) throw new Error(`PUT upload → ${put.status}`);
  return api("uploads/confirm", { key: reservation.key, token: reservation.token, mime, kind });
}

async function run(label, body) {
  const started = Date.now();
  const estimate = await api("swaps/estimate", body);
  console.log(`[${label}] estimate $${(estimate.costCents / 100).toFixed(2)}; submitting`);
  let task = await api("swaps", body, { "Idempotency-Key": `e2e-${randomUUID()}` });
  let last = "";
  while (!["succeeded", "failed", "needs_input", "cancelled", "expired"].includes(task.status)) {
    await new Promise((r) => setTimeout(r, 10000));
    task = await api(`swaps/${task.id}`);
    const line = `${task.status}${task.queue?.position ? ` #${task.queue.position}` : ""}`;
    if (line !== last) console.log(`[${label}] ${Math.round((Date.now() - started) / 1000)}s ${line}`);
    last = line;
  }
  if (task.status !== "succeeded") throw new Error(`[${label}] ${task.status}: ${task.message ?? ""}`);
  const video = await fetch(new URL(task.outputs[0].url, base), { headers: { Origin: base } });
  const file = join(outDir, `${label}.mp4`);
  await writeFile(file, Buffer.from(await video.arrayBuffer()));
  console.log(`[${label}] done in ${Math.round((Date.now() - started) / 1000)}s → ${file} (${(await stat(file)).size} bytes)`);
  return file;
}

await mkdir(outDir, { recursive: true });
const generated = await run("generate", {
  kind: "generate",
  seconds: 5,
  aspectRatio: "16:9",
  prompt: "A man in his 40s wearing a navy suit walks slowly toward the camera along a sunny city sidewalk, full body visible, single continuous handheld shot, natural light, street ambience.",
});
const source = await upload(generated, "video/mp4", "video");
const char = await upload(character, "image/png", "image");
console.log(`[swap] source measured at ${source.seconds}s`);
await run("swap", {
  kind: "swap",
  prompt: "Replace the man with the woman in the reference image. Keep the street, camera movement and lighting.",
  video: source,
  character: char,
});
