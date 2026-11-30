import { decryptCueKey, findCueKey } from "./cue-keys";
import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";
import { cueCredential, HttpError, mediaToken, verifyMedia } from "./cue";
import {
  estimateCents,
  FAL_MODELS,
  falInitiateUpload,
  falOutput,
  falPut,
  falRefresh,
  falSubmit,
  falVideoSeconds,
  signTarget,
  verifyTarget,
  type FalTask,
} from "./fal";
import { getDb } from "./db";
import { swaps } from "./db/schema";
import { GENERATE_RATIOS, GENERATE_SECONDS, MAX_REFERENCES, credits } from "./options";
import { MAX_SWAP_SECONDS, MIN_SWAP_SECONDS, planStatus, studioPlanStatus } from "./plan";
import { sessionFor } from "./session";
import { readJsonBody as body } from "./request-body";

const TERMINAL = ["succeeded", "failed", "needs_input", "cancelled", "expired"];
const REFUNDABLE = ["failed", "needs_input", "cancelled", "expired"];
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"];
const VIDEO_TYPES = ["video/mp4", "video/quicktime"];
const json = (body: unknown, status = 200) =>
  NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });

async function currentUser(req: NextRequest) {
  const session = await sessionFor(req.headers);
  if (!session) throw new HttpError("Sign in to continue.", 401);
  return session.user;
}
function sameOrigin(req: NextRequest) {
  const origin = req.headers.get("origin");
  if (!origin || new URL(origin).host !== req.headers.get("host"))
    throw new HttpError("Untrusted request origin.", 403);
}
async function requirePlan(
  userId: string,
  executor?: Parameters<typeof planStatus>[1],
) {
  const plan = await planStatus(userId, executor);
  if (!plan.active) throw new HttpError("Add credits to start creating.", 402);
  return plan;
}
const uploadToken = (userId: string, key: string, mime: string) =>
  mediaToken(mediaOwner(userId), key, 0, `upload:${mime}`);
function mediaOwner(userId: string) {
  const credential = cueCredential.getStore();
  return credential ? JSON.stringify([userId, credential.id]) : userId;
}

async function withTaskCredential<T>(row: Pick<typeof swaps.$inferSelect, "userId" | "cueKeyId">, request: () => Promise<T>) {
  if (!row.cueKeyId) return cueCredential.run(null, request);
  const key = await findCueKey(row.userId, row.cueKeyId);
  if (!key) throw new HttpError("The API key for this video is unavailable.", 409);
  return cueCredential.run({ id: key.id, key: decryptCueKey(key) }, request);
}

function ownUpload(userId: string, input: Record<string, unknown>) {
  if (
    typeof input.key !== "string" ||
    typeof input.mime !== "string" ||
    ![...IMAGE_TYPES, ...VIDEO_TYPES].includes(input.mime) ||
    !verifyMedia(mediaOwner(userId), input.key, 0, input.token, `upload:${input.mime}`)
  )
    throw new HttpError("Upload not found. Start the upload again.", 404);
  return input.key;
}

/** Public task shape: status, progress and our own output URLs only. */
export function publicSwap(row: typeof swaps.$inferSelect) {
  const task = (row.task ?? {}) as {
    processing_state?: string;
    progress?: unknown;
    estimate?: unknown;
    message?: string;
    outputs?: { mime: string }[];
    queue?: unknown;
    expires_at?: string;
  };
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    processingState: task.processing_state,
    prompt: row.prompt,
    seconds: row.seconds,
    costCents: row.costCents,
    refunded: row.refunded,
    createdAt: row.createdAt.toISOString(),
    progress: task.progress,
    estimate: task.estimate,
    queue: task.queue,
    message: task.message,
    expiresAt: task.expires_at,
    outputs: (task.outputs ?? []).map((output, index) => ({
      mime: output.mime,
      url: `/api/swap/swaps/${row.id}/outputs/${index}`,
    })),
  };
}

/** Pull the latest task state; a swap that ends without a result stops
 * counting against the credit. */
async function refresh(row: typeof swaps.$inferSelect) {
  if (TERMINAL.includes(row.status)) return row;
  const db = await getDb();
  if (!row.taskId) {
    // Never reached fal (its answer was lost and nobody retried):
    // after a while, stop holding its cost.
    if (Date.now() - row.createdAt.getTime() < 15 * 60 * 1000) return row;
    const [failed] = await db
      .update(swaps)
      .set({ status: "failed", refunded: true, updatedAt: new Date() })
      .where(and(eq(swaps.id, row.id), isNull(swaps.taskId)))
      .returning();
    return failed ?? row;
  }
  const task = await withTaskCredential(row, () => falRefresh(row.task as unknown as FalTask));
  const status = String(task.status);
  const [updated] = await db
    .update(swaps)
    .set({
      status,
      task: task as unknown as Record<string, unknown>,
      refunded: REFUNDABLE.includes(status) ? true : row.refunded,
      updatedAt: new Date(),
    })
    .where(eq(swaps.id, row.id))
    .returning();
  return updated ?? row;
}

/** fal publishes per-second prices but not a per-request charge, so the
 * estimate is what a creation counts against the credit. */
function estimatePrice(kind: "generate" | "swap", seconds: number, references: number) {
  return { costCents: estimateCents(kind, seconds, references), requiredCredits: null as number | null };
}

/** Turn a request into the fal task input, plus what prices it.
 * Only signed media from this user is accepted. */
export function buildRequest(userId: string, input: Record<string, unknown>) {
  const text =
    typeof input.prompt === "string" ? input.prompt.trim().slice(0, 1600) : "";
  if (input.kind === "generate") {
    if (text.length < 3)
      throw new HttpError("Describe the video you want to create.");
    const seconds = Number(input.seconds);
    if (!GENERATE_SECONDS.includes(seconds))
      throw new HttpError("Choose a length of 5, 10 or 15 seconds.");
    const ratio = String(input.aspectRatio ?? "16:9");
    if (!GENERATE_RATIOS.includes(ratio))
      throw new HttpError("Choose a 16:9, 9:16 or 1:1 video.");
    const references = Array.isArray(input.references)
      ? (input.references as Record<string, unknown>[])
      : [];
    if (references.length > MAX_REFERENCES)
      throw new HttpError(`Use up to ${MAX_REFERENCES} reference images.`);
    if (
      !references.every((ref) => verifyMedia(mediaOwner(userId), ref?.url, 0, ref?.token, "image"))
    )
      throw new HttpError("Upload the reference images again.");
    const task = {
      prompt: text,
      duration: seconds,
      aspect_ratio: ratio,
      resolution: "768P",
      ...(references.length ? { reference_image_urls: references.map((ref) => ref.url) } : {}),
    };
    return {
      kind: "generate" as const,
      endpoint: FAL_MODELS.generate,
      seconds,
      prompt: text,
      task,
      references: references.length,
    };
  }
  const video = input.video as Record<string, unknown> | undefined;
  const character = input.character as Record<string, unknown> | undefined;
  if (!video || !verifyMedia(mediaOwner(userId), video.url, video.seconds, video.token, "video"))
    throw new HttpError("Upload the source video again.");
  if (!character || !verifyMedia(mediaOwner(userId), character.url, 0, character.token, "image"))
    throw new HttpError("Upload the character image again.");
  const prompt =
    text.length >= 3
      ? text
      : "Replace the main character with the character in the reference image. Preserve the source scene and movement.";
  if (
    typeof video.seconds !== "number" ||
    !Number.isInteger(video.seconds) ||
    video.seconds < MIN_SWAP_SECONDS ||
    video.seconds > MAX_SWAP_SECONDS
  ) throw new HttpError(`Upload a video between ${MIN_SWAP_SECONDS} and ${MAX_SWAP_SECONDS} seconds long.`);
  const seconds = video.seconds;
  const task = {
    video_url: video.url,
    reference_image_urls: [character.url],
    prompt,
    resolution: "768P",
  };
  return {
    kind: "swap" as const,
    endpoint: FAL_MODELS.swap,
    seconds,
    prompt,
    task,
    references: 1,
  };
}

async function createSwap(req: NextRequest, userId: string) {
  const key = req.headers.get("idempotency-key");
  if (!key || !/^[A-Za-z0-9_-]{8,128}$/.test(key))
    throw new HttpError("A valid idempotency key is required.");
  const {
    kind,
    endpoint,
    seconds,
    prompt,
    task: request,
    references,
  } = buildRequest(userId, await body(req));
  const credential = cueCredential.getStore();
  const { costCents: cents, requiredCredits } = estimatePrice(kind, seconds, references);
  const db = await getDb();
  // Serialize reservations per user so two tabs can't overspend the credit.
  const reserved = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${userId}))`);
    const [existing] = await tx
      .select()
      .from(swaps)
      .where(and(eq(swaps.userId, userId), eq(swaps.idempotencyKey, key)));
    // A definite rejection was refunded; retrying it under the same key
    // would create a video that never counts against the credit.
    if (existing?.refunded && !existing.taskId)
      throw new HttpError("That attempt didn't go through. Start it again.", 409);
    if (existing) return existing;
    const plan = credential ? null : await requirePlan(userId, tx);
    if (plan && cents > plan.remainingCents)
      throw new HttpError(
        `This video costs ${credits(cents)} and you have ${credits(plan.remainingCents)} left.`,
        402,
      );
    const [row] = await tx
      .insert(swaps)
      .values({
        id: randomUUID(),
        userId,
        kind,
        idempotencyKey: key,
        prompt,
        seconds,
        costCents: cents,
        cueKeyId: credential?.id,
        // The timestamp column has no timezone and Drizzle reads it as UTC.
        // Write UTC explicitly so the database session timezone cannot shift it.
        createdAt: new Date(),
      })
      .returning();
    return row!;
  });
  if (reserved.taskId) return reserved;
  if ((reserved.cueKeyId ?? null) !== (credential?.id ?? null))
    throw new HttpError("Your API key changed. Start a new creation.", 409);
  try {
    const task = await falSubmit(endpoint, request);
    const [row] = await db
      .update(swaps)
      .set({
        taskId: String(task.id),
        status: String(task.status),
        task: task as unknown as Record<string, unknown>,
        updatedAt: new Date(),
      })
      .where(eq(swaps.id, reserved.id))
      .returning();
    return row!;
  } catch (error) {
    // Only a definite rejection refunds; an unknown outcome keeps the
    // reservation so a retry with the same key reaches the same task.
    if (error instanceof HttpError && error.status < 500)
      await db
        .update(swaps)
        .set({ status: "failed", refunded: true, updatedAt: new Date() })
        .where(eq(swaps.id, reserved.id));
    if (error instanceof HttpError && error.addCreditsUrl && requiredCredits !== null && error.missingCredits === undefined) {
      throw new HttpError(
        `This video needs at least ${requiredCredits.toLocaleString("en-US")} credits (US$${(requiredCredits / 100).toFixed(2)}) available. Top up to keep creating.`,
        error.status,
        error.addCreditsUrl,
      );
    }
    throw error;
  }
}

export async function handleSwap(req: NextRequest, segments: string[]) {
  try {
    if (req.method !== "GET") sameOrigin(req);
    const path = segments.join("/");
    const user = await currentUser(req);
    const db = await getDb();

    const usesCurrentKey = req.method === "POST" && (path === "swaps" || path === "swaps/estimate" || path.startsWith("uploads"));
    const saved = usesCurrentKey ? await findCueKey(user.id) : undefined;
    return await cueCredential.run(saved ? { id: saved.id, key: decryptCueKey(saved) } : null, async () => {
      if (path === "me" && req.method === "GET")
        return json({
          user: { email: user.email },
          plan: await studioPlanStatus(user.id),
        });

      if (path === "swaps" && req.method === "GET") {
        const rows = await db
          .select()
          .from(swaps)
          .where(and(eq(swaps.userId, user.id), isNull(swaps.deletedAt)))
          .orderBy(desc(swaps.createdAt))
          .limit(50);
        const fresh = await Promise.all(
          rows.map((row) => refresh(row).catch(() => row)),
        );
        return json({ swaps: fresh.map(publicSwap) });
      }
      if (path === "swaps" && req.method === "POST")
        return json(publicSwap(await createSwap(req, user.id)), 201);
      if (path === "swaps/estimate" && req.method === "POST") {
        if (!saved) await requirePlan(user.id);
        const { kind, seconds, references } = buildRequest(user.id, await body(req));
        const { costCents } = estimatePrice(kind, seconds, references);
        return json({ costCents });
      }

      const match = path.match(
        /^swaps\/([0-9a-f-]{36})(?:\/outputs\/(\d{1,2}))?$/,
      );
      // Deleting hides a finished video and blocks its output URLs; the cost
      // keeps counting.
      if (match && !match[2] && req.method === "DELETE") {
        const [row] = await db
          .update(swaps)
          .set({ deletedAt: new Date(), updatedAt: new Date() })
          .where(
            and(
              eq(swaps.id, match[1]),
              eq(swaps.userId, user.id),
              isNull(swaps.deletedAt),
              inArray(swaps.status, TERMINAL),
            ),
          )
          .returning({ id: swaps.id });
        if (!row)
          throw new HttpError("Only finished videos can be deleted.", 404);
        return json({ deleted: true });
      }
      if (match && req.method === "GET") {
        const [row] = await db
          .select()
          .from(swaps)
          .where(
            and(
              eq(swaps.id, match[1]),
              eq(swaps.userId, user.id),
              isNull(swaps.deletedAt),
            ),
          );
        if (!row) throw new HttpError("Swap not found.", 404);
        if (!match[2]) return json(publicSwap(await refresh(row)));
        if (!row.taskId) throw new HttpError("This swap has no result yet.", 404);
        const output = ((row.task ?? {}) as { outputs?: { url?: string }[] }).outputs?.[Number(match[2])];
        if (!output?.url) throw new HttpError("This swap has no result yet.", 404);
        const response = await falOutput(output.url, req.headers.get("range"));
        const headers = new Headers({
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
        });
        for (const name of [
          "content-type",
          "content-length",
          "content-range",
          "accept-ranges",
        ]) {
          const value = response.headers.get(name);
          if (value) headers.set(name, value);
        }
        if (req.nextUrl.searchParams.has("download"))
          headers.set(
            "Content-Disposition",
            'attachment; filename="recast-reel.mp4"',
          );
        return new NextResponse(response.body, {
          status: response.status,
          headers,
        });
      }

      // Uploads: the browser PUTs bytes to uploads/put on this server, which
      // streams them to a fal storage URL it reserved and signed.
      if (path === "uploads" && req.method === "POST") {
        if (!saved) await requirePlan(user.id);
        const input = await body(req);
        const mime = String(input.mime),
          size = Number(input.size);
        const image = IMAGE_TYPES.includes(mime);
        if (!image && !VIDEO_TYPES.includes(mime))
          throw new HttpError(
            image ? "Unsupported image." : "Upload an MP4 or MOV video.",
          );
        if (
          !Number.isInteger(size) ||
          size <= 0 ||
          size > (image ? 20 : 500) * 1024 * 1024
        )
          throw new HttpError(
            image ? "Images must be under 20 MB." : "Videos must be under 500 MB.",
            413,
          );
        const reservation = await falInitiateUpload(String(input.name || "upload").slice(0, 200), mime);
        const put = new URLSearchParams({ target: reservation.uploadUrl, mime, sig: signTarget(reservation.uploadUrl, mime) });
        return json(
          {
            key: reservation.fileUrl,
            token: uploadToken(user.id, reservation.fileUrl, mime),
            uploadUrl: `/api/swap/uploads/put?${put}`,
          },
          201,
        );
      }
      if (path === "uploads/put" && req.method === "PUT") {
        const target = req.nextUrl.searchParams.get("target") ?? "";
        const mime = req.nextUrl.searchParams.get("mime") ?? "";
        if (![...IMAGE_TYPES, ...VIDEO_TYPES].includes(mime) || !verifyTarget(target, mime, req.nextUrl.searchParams.get("sig") ?? ""))
          throw new HttpError("Upload not found. Start the upload again.", 404);
        await falPut(target, mime, req.body, req.headers.get("content-length"));
        return json({ uploaded: true });
      }
      if (path === "uploads/confirm" && req.method === "POST") {
        const input = await body(req);
        const confirmed = { url: ownUpload(user.id, input) };
        const expectedKind = IMAGE_TYPES.includes(String(input.mime)) ? "image" : "video";
        if (input.kind !== expectedKind)
          throw new HttpError("The uploaded media type does not match. Upload it again.", 422);
        if (expectedKind === "image")
          return json({
            url: confirmed.url,
            seconds: 0,
            token: mediaToken(mediaOwner(user.id), confirmed.url, 0, "image"),
          });
        const measured = await falVideoSeconds(confirmed.url);
        if (
          measured < MIN_SWAP_SECONDS - 0.5 ||
          measured > MAX_SWAP_SECONDS + 0.5
        )
          throw new HttpError(
            `Swaps need a video between ${MIN_SWAP_SECONDS} and ${MAX_SWAP_SECONDS} seconds long.`,
            422,
          );
        const seconds = Math.min(
          MAX_SWAP_SECONDS,
          Math.max(MIN_SWAP_SECONDS, Math.ceil(measured)),
        );
        return json({
          url: confirmed.url,
          seconds,
          token: mediaToken(mediaOwner(user.id), confirmed.url, seconds, "video"),
        });
      }
      throw new HttpError("Not found.", 404);
    });
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 502;
    if (!(error instanceof HttpError))
      console.error("Swap request failed", error);
    return json(
      {
        ...(error instanceof HttpError && error.addCreditsUrl ? { addCreditsUrl: error.addCreditsUrl } : {}),
        message:
          error instanceof HttpError
            ? error.missingCredits === undefined
              ? error.message
              : `Add ${error.missingCredits.toLocaleString("en-US")} more credits (US$${(error.missingCredits / 100).toFixed(2)}) to keep creating.`
            : "Something went wrong. Please retry.",
      },
      status,
    );
  }
}
