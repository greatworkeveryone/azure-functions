// A work request created in myBuildings cannot be taken back, and the create call has no idempotency
// key. This records each attempt (per person and exact payload) before anything is sent, so a double
// click, a client retry, or a retry after the read-back failed cannot create a second request.
// In memory, per Function instance: it covers the retry windows seen in practice (seconds to minutes)
// but not two instances racing; a durable record would need a table (no migration in this package).

import { createHash } from "crypto";

export const ATTEMPT_TTL_MS = 10 * 60 * 1000;
export const UNCERTAIN_HOLD_MS = 2 * 60 * 1000;

type Attempt = { at: number; id?: number; state: "inflight" | "created" | "uncertain" };
const attempts = new Map<string, Attempt>();

export type AttemptCheck =
  | { kind: "send" }
  | { kind: "reuse"; id: number }
  | { kind: "wait"; reason: "inflight" | "uncertain" };

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${stable(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function attemptKey(who: string, payload: unknown): string {
  return createHash("sha256").update(`${who}\n${stable(payload)}`).digest("hex");
}

/** Who is asking, for the key only (the role gate has already run): the token's oid, unverified. */
export function callerOid(token: string | null): string {
  try {
    const part = token?.split(".")[1];
    if (!part) return "unknown";
    const oid = JSON.parse(Buffer.from(part, "base64url").toString("utf8")).oid;
    return typeof oid === "string" && oid ? oid : "unknown";
  } catch {
    return "unknown";
  }
}

function sweep(now: number): void {
  for (const [k, a] of attempts) if (now - a.at > ATTEMPT_TTL_MS) attempts.delete(k);
}

/** Checks the key and, when a send is allowed, marks it in flight in the same step. */
export function beginAttempt(key: string, now = Date.now()): AttemptCheck {
  sweep(now);
  const prior = attempts.get(key);
  if (prior?.state === "created" && prior.id != null) return { id: prior.id, kind: "reuse" };
  if (prior?.state === "inflight") return { kind: "wait", reason: "inflight" };
  if (prior?.state === "uncertain" && now - prior.at < UNCERTAIN_HOLD_MS) return { kind: "wait", reason: "uncertain" };
  attempts.set(key, { at: now, state: "inflight" });
  return { kind: "send" };
}

export const markCreated = (key: string, id: number, now = Date.now()): void => {
  attempts.set(key, { at: now, id, state: "created" });
};
/** myBuildings refused it outright: nothing was created, so a retry is safe. */
export const markRefused = (key: string): void => {
  attempts.delete(key);
};
/** The call failed without an answer (timeout, dropped connection): it may have landed. */
export const markUncertain = (key: string, now = Date.now()): void => {
  attempts.set(key, { at: now, state: "uncertain" });
};
export const resetAttemptsForTest = (): void => attempts.clear();
