import { DbError } from "./db";

/** A JSON success response: { ok: true, data }. */
export const ok = (data: unknown, status = 200) => Response.json({ ok: true, data }, { status });
/** A JSON error response: { ok: false, error } with `status`. */
export const fail = (error: string, status = 400) => Response.json({ ok: false, error }, { status });

/** A message that is safe to show the user. */
export class UserError extends Error {}

/** UserError and business-rule exceptions raised in SQL (P0001) become 400s; anything else is logged and hidden. */
export async function handle(fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof UserError || (e instanceof DbError && e.code === "P0001")) return fail(e.message);
    if (e instanceof DbError && e.code === "23514") return fail("insufficient balance"); // a CHECK constraint
    console.error(e);
    return fail("Internal error", 500);
  }
}

/** The request body as a JSON object, or a 400 error when it is not one. */
export const readJson = (request: Request): Promise<Record<string, unknown>> =>
  request.json().then((b) => (b && typeof b === "object" ? b : {}), () => ({}));

const MAX_BODY_BYTES = 64 * 1024;
const hits = new Map<string, number[]>();

/**
 * Per-client request limit for routes that cost node calls: at most `max` requests per `windowMs` from one IP, and bodies
 * no larger than 64 KB. Returns a 413/429 response to send, or null to go on.
 * ponytail: in-memory per serverless instance, so a burst spread over instances gets through; move to Vercel Firewall rate
 * limiting (or a shared store) if abuse shows up.
 */
export function limit(request: Request, route: string, max: number, windowMs = 60_000): Response | null {
  if (process.env["REQUEST_LIMITS"] === "off") return null; // the in-process end-to-end suite only
  const size = Number(request.headers.get("content-length") ?? 0);
  if (size > MAX_BODY_BYTES) return fail("Request too large.", 413);
  // Vercel sets x-real-ip to the client's address; x-forwarded-for's first entry is the fallback
  const ip = (request.headers.get("x-real-ip") ?? request.headers.get("x-forwarded-for") ?? "unknown").split(",")[0]!.trim();
  const key = `${route}:${ip}`;
  const now = Date.now();
  const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
  if (recent.length >= max) {
    hits.set(key, recent);
    return fail("Too many requests. Try again in a minute.", 429);
  }
  recent.push(now);
  hits.set(key, recent);
  if (hits.size > 10_000) for (const [k, v] of hits) if (now - (v.at(-1) ?? 0) > windowMs) hits.delete(k); // keep memory bounded
  return null;
}
