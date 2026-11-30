import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, timingSafeEqual } from "node:crypto";
import { authSecret } from "./config";

/** Keep provider credentials (a user's own fal key) scoped to a single async
 * request or task. Without one, the server's FAL_KEY is used. */
export const cueCredential = new AsyncLocalStorage<{ id: string; key: string } | null>();

export class HttpError extends Error {
  constructor(
    message: string,
    public status = 400,
    public addCreditsUrl?: string,
    public missingCredits?: number,
  ) {
    super(message);
  }
}

/** Media references are signed for one user so nobody can swap with
 * someone else's upload or misstate a video's length. */
function sign(payload: string) {
  const secret = authSecret();
  if (!secret) throw new HttpError("Server is not configured.", 503);
  return createHmac("sha256", secret).update(payload).digest("base64url");
}
export type MediaPurpose = "image" | "video" | `upload:${string}`;
export function mediaToken(userId: string, url: string, seconds: number, purpose: MediaPurpose) {
  return sign(JSON.stringify([userId, url, seconds, purpose]));
}
export function verifyMedia(
  userId: string,
  url: unknown,
  seconds: unknown,
  token: unknown,
  purpose: MediaPurpose,
) {
  if (
    typeof url !== "string" ||
    typeof token !== "string" ||
    typeof seconds !== "number"
  )
    return false;
  const a = Buffer.from(token),
    b = Buffer.from(mediaToken(userId, url, seconds, purpose));
  return a.length === b.length && timingSafeEqual(a, b);
}
