// Inbound email screening (U4): the two routes the Incoming page uses.
//   GET  /api/getEmailScreenings?emailIds=1,2,3   the newest screening of each email, with plain reasons
//   POST /api/overrideEmailScreening              a manager lets money actions go ahead on a dangerous email
// Both are inbound only: nothing here sends, forwards or replies, and nothing opens a link. With the
// `emailScreening` flag off, the first answers { enabled: false } without reading any screening table and the
// second refuses; the Incoming page then looks exactly as it did. See docs/security/email-screening.md.

import { app, HttpRequest, HttpResponseInit, InvocationContext } from "@azure/functions";
import { closeConnection, createRequestConnection } from "../db";
import { AppRole, extractToken, requireRole, unauthorizedResponse, verifiedIdentityFromRequest } from "../auth";
import { resolveLedgerActor } from "../ledger/actor";
import { FINDING_COPY, LEVEL_HEADLINE } from "../emailScreening/copy";
import { screeningEnabled } from "../emailScreening/run";
import { insertOverride, latestScreenings, overridesFor, type StoredScreening } from "../emailScreening/store";
import { checkRateLimit } from "../rateLimit";
import { tooManyRequests } from "../rateLimitResponse";
import { errorMessage } from "../errorMessage";

const READ_ROLES = [AppRole.FACILITIES, AppRole.FACILITIES_APPROVAL, AppRole.ACCOUNTS, AppRole.ACCOUNTS_APPROVAL];
// Mirrors the frontend's `canOverrideEmailScreening`: managers, and above them (requireRole's hierarchy) CFO, directors, admin.
export const OVERRIDE_ROLES = [AppRole.FACILITIES_APPROVAL, AppRole.ACCOUNTS_APPROVAL];
const MAX_IDS = 100;
export const REASON_MIN = 10;
export const REASON_MAX = 500;

function present(screening: StoredScreening, override: { actorName: string; createdAt: Date | null; reason: string } | null) {
  const level = screening.level;
  return {
    emailId: screening.emailId,
    headline: level === "unscreened" ? "Not screened" : LEVEL_HEADLINE[level],
    level,
    override: override ? { actorName: override.actorName, at: override.createdAt, reason: override.reason } : null,
    reasons: screening.findings.map((f) => ({
      advice: FINDING_COPY[f.code]?.advice ?? "",
      code: f.code,
      detail: f.detail,
      severity: f.severity,
      title: FINDING_COPY[f.code]?.title ?? "",
    })),
    screeningId: screening.screeningId,
    toneStatus: screening.toneStatus,
  };
}

export async function getEmailScreenings(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();
  const denied = await requireRole(request, READ_ROLES);
  if (denied) return denied;

  const ids = [...new Set((request.query.get("emailIds") ?? "").split(",").map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0))];
  if (ids.length > MAX_IDS) return { status: 400, jsonBody: { error: `emailIds accepts at most ${MAX_IDS} ids` } };

  let connection;
  try {
    connection = await createRequestConnection(token);
    if (!(await screeningEnabled(connection))) return { status: 200, jsonBody: { available: true, enabled: false, screenings: [] } };
    try {
      const latest = await latestScreenings(connection, ids);
      const overrides = await overridesFor(connection, [...latest.values()].map((s) => s.screeningId));
      const screenings = [...latest.values()].map((s) => present(s, overrides.find((o) => o.screeningId === s.screeningId) ?? null));
      return { status: 200, jsonBody: { available: true, enabled: true, screenings } };
    } catch (error: unknown) {
      // The tables may not exist yet (migration 213 not applied): the page shows "not screened", mail is unaffected.
      context.warn("getEmailScreenings: could not read screenings:", errorMessage(error));
      return { status: 200, jsonBody: { available: false, enabled: true, screenings: [] } };
    }
  } catch (error: unknown) {
    context.error("getEmailScreenings failed:", errorMessage(error));
    return { status: 200, jsonBody: { available: false, enabled: false, screenings: [] } };
  } finally {
    if (connection) closeConnection(connection);
  }
}

export async function overrideEmailScreening(request: HttpRequest, context: InvocationContext): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();
  const denied = await requireRole(request, OVERRIDE_ROLES);
  if (denied) return denied;
  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();
  const limit = checkRateLimit(`overrideEmailScreening:${identity.oid}`, { limit: 30, windowMs: 60_000 });
  if (!limit.allowed) return tooManyRequests(limit.retryAfterMs);

  const body = ((await request.json().catch(() => null)) ?? {}) as { EmailID?: unknown; Reason?: unknown };
  if (typeof body.EmailID !== "number" || !Number.isInteger(body.EmailID) || body.EmailID <= 0) {
    return { status: 400, jsonBody: { error: "EmailID (a whole number) is required" } };
  }
  const reason = typeof body.Reason === "string" ? body.Reason.trim() : "";
  if (reason.length < REASON_MIN || reason.length > REASON_MAX) {
    return { status: 400, jsonBody: { error: `Say why in ${REASON_MIN} to ${REASON_MAX} characters, for example who you phoned and what they confirmed.` } };
  }

  let connection;
  try {
    connection = await createRequestConnection(token);
    if (!(await screeningEnabled(connection))) return { status: 409, jsonBody: { error: "Email screening is not switched on." } };
    const screening = (await latestScreenings(connection, [body.EmailID])).get(body.EmailID);
    if (!screening || screening.level !== "danger") return { status: 409, jsonBody: { error: "This email is not marked as dangerous, so there is nothing to approve." } };
    const existing = await overridesFor(connection, [screening.screeningId]);
    if (existing.length > 0) return { status: 200, jsonBody: { overrideId: existing[0].overrideId, alreadyOverridden: true } };
    // The role as the ledger records it for this person (their AppUsers row), for the approval record only: nothing here compares it.
    const actor = await resolveLedgerActor(request, connection).catch(() => null);
    const overrideId = await insertOverride(connection, {
      actorName: identity.name,
      actorOid: identity.oid,
      actorRole: actor && actor.kind === "user" ? actor.role || null : null,
      emailId: body.EmailID,
      level: screening.level,
      reason,
      screeningId: screening.screeningId,
    });
    context.log(`overrideEmailScreening: email ${body.EmailID} screening ${screening.screeningId} approved by ${identity.oid}`);
    return { status: 200, jsonBody: { overrideId, alreadyOverridden: false } };
  } catch (error: unknown) {
    context.error("overrideEmailScreening failed:", errorMessage(error));
    return { status: 500, jsonBody: { error: "Could not record the approval" } };
  } finally {
    if (connection) closeConnection(connection);
  }
}

app.http("getEmailScreenings", { authLevel: "anonymous", handler: getEmailScreenings, methods: ["GET"] });
app.http("overrideEmailScreening", { authLevel: "anonymous", handler: overrideEmailScreening, methods: ["POST"] });
