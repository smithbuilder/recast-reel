import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { estimateCents, falRefresh, falSubmit, isFalHost, signTarget, verifyTarget, type FalTask } from "../lib/fal";
import { buildRequest } from "../lib/swap-api";
import { mediaToken } from "../lib/cue";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
process.env.FAL_KEY = "test-key";

test("prices match fal's published rates", () => {
  assert.equal(estimateCents("generate", 5), 30); // $0.06/s at 768P
  assert.equal(estimateCents("generate", 15, 6), 98); // 6th reference image costs $0.08
  assert.equal(estimateCents("swap", 10), 225); // fal's own example: ~$2.25 for 10 s
  assert.equal(estimateCents("swap", 3), 43 + 36); // 5 s output minimum ($0.425) + 3 s of input tokens
});

test("only fal hosts are trusted for queue, upload and media URLs", () => {
  for (const ok of ["https://queue.fal.run/x", "https://v3.fal.media/files/a.mp4", "https://rest.fal.ai/storage", "https://storage.googleapis.com/b/o"])
    assert.ok(isFalHost(ok), ok);
  for (const bad of ["http://v3.fal.media/a", "https://fal.media.evil.com/a", "https://evil.com/fal.ai", "https://user:pw@fal.run/a", "javascript:alert(1)", 42])
    assert.equal(isFalHost(bad), false, String(bad));
});

test("upload targets are signed per URL and MIME", () => {
  const sig = signTarget("https://v3.fal.media/up/1", "video/mp4");
  assert.ok(verifyTarget("https://v3.fal.media/up/1", "video/mp4", sig));
  assert.equal(verifyTarget("https://v3.fal.media/up/2", "video/mp4", sig), false);
  assert.equal(verifyTarget("https://v3.fal.media/up/1", "image/png", sig), false);
});

test("generate builds an H3 reference-to-video request", () => {
  const built = buildRequest("u", { kind: "generate", prompt: "A fox in snow", seconds: 10, aspectRatio: "9:16" });
  assert.equal(built.endpoint, "minimax/h3/reference-to-video");
  assert.deepEqual(built.task, { prompt: "A fox in snow", duration: 10, aspect_ratio: "9:16", resolution: "768P" });
  const ref = "https://v3.fal.media/files/r.png";
  const withRef = buildRequest("u", { kind: "generate", prompt: "A fox", seconds: 5, references: [{ url: ref, token: mediaToken("u", ref, 0, "image") }] });
  assert.deepEqual((withRef.task as { reference_image_urls?: string[] }).reference_image_urls, [ref]);
});

function stub(routes: Record<string, () => Response>) {
  const calls: { url: string; init?: RequestInit }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    const hit = Object.entries(routes).find(([prefix]) => url.startsWith(prefix));
    if (!hit) throw new Error("unexpected fetch " + url);
    return hit[1]();
  }) as typeof fetch;
  return calls;
}
const jsonResponse = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

test("submit and poll map fal's queue onto studio task states", async () => {
  const base = "https://queue.fal.run/minimax/h3/reference-to-video/requests/abc";
  const calls = stub({ "https://queue.fal.run/minimax/h3/reference-to-video": () => jsonResponse({ request_id: "abc", status_url: base + "/status", response_url: base }) });
  const task = await falSubmit("minimax/h3/reference-to-video", { prompt: "x" });
  assert.equal(calls[0].init?.method, "POST");
  assert.equal((calls[0].init?.headers as Record<string, string>).Authorization, "Key test-key");
  assert.equal(task.status, "queued");

  stub({ [base + "/status"]: () => jsonResponse({ status: "IN_QUEUE", queue_position: 2 }) });
  assert.deepEqual((await falRefresh(task)).queue, { position: 3 });
  stub({ [base + "/status"]: () => jsonResponse({ status: "IN_PROGRESS" }) });
  assert.equal((await falRefresh(task)).processing_state, "processing");

  stub({ [base + "/status"]: () => jsonResponse({ status: "COMPLETED" }), [base]: () => jsonResponse({ video: { url: "https://v3.fal.media/out.mp4", content_type: "video/mp4" } }) });
  const done = await falRefresh(task);
  assert.equal(done.status, "succeeded");
  assert.deepEqual(done.outputs, [{ mime: "video/mp4", url: "https://v3.fal.media/out.mp4" }]);

  stub({ [base + "/status"]: () => jsonResponse({ status: "COMPLETED" }), [base]: () => jsonResponse({ detail: [{ msg: "video too long" }] }, 422) });
  const failed = await falRefresh(task);
  assert.equal(failed.status, "failed");
  assert.match(failed.message!, /video too long/);
});

test("an out-of-credit fal account surfaces as a 402 with a billing link", async () => {
  stub({ "https://queue.fal.run/": () => jsonResponse({ detail: "User is locked. Reason: Exhausted balance." }, 403) });
  await assert.rejects(falSubmit("minimax/h3/reference-to-video", { prompt: "x" }), (e: { status: number; addCreditsUrl?: string }) =>
    e.status === 402 && e.addCreditsUrl === "https://fal.ai/dashboard/billing");
});

test("results pointing off fal are refused", async () => {
  const task: FalTask = { id: "a", status: "queued", fal: { endpoint: "e", status_url: "https://queue.fal.run/e/requests/a/status", response_url: "https://queue.fal.run/e/requests/a" } };
  stub({ [task.fal.status_url]: () => jsonResponse({ status: "COMPLETED" }), [task.fal.response_url]: () => jsonResponse({ video: { url: "https://evil.example/x.mp4" } }) });
  assert.equal((await falRefresh(task)).status, "failed");
});
