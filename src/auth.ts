import { HttpRequest, HttpResponseInit } from "@azure/functions";
import { TYPES } from "tedious";
import { noteAccess } from "./access/accessEvents";
import { closeConnection, createServiceConnection, executeQuery } from "./db";
import { acceptedAudiences } from "./apiAudience";
import { isDevOverrideEnabled, KeyFetchError, verifyEntraToken, verifyEntraTokenStrict } from "./jwt";
import { roleForbiddenResponse } from "./roleRefusal";
import { Sentry } from "./sentry";

export enum AppRole {
  ACCOUNTS            = "accounts",
  ACCOUNTS_APPROVAL   = "accounts_manager",
  ADMIN               = "admin",
  CFO                 = "cfo",
  DIRECTOR            = "director",
  FACILITIES          = "facilities",
  FACILITIES_APPROVAL = "facilities_manager",
  USER                = "user",
}

export function extractToken(request: HttpRequest): string | null {
  const authHeader = request.headers.get("authorization");
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return null;
  }
  return authHeader.replace("Bearer ", "").trim() || null;
}

export function unauthorizedResponse(): HttpResponseInit {
  return {
    status: 401,
    jsonBody: { error: "No authorization token provided" },
  };
}

// A token that is missing, expired, forged or for another tenant: the caller is not signed in,
// so the client signs in again (401). A valid token with too little role is 403.
export function invalidTokenResponse(): HttpResponseInit {
  return { status: 401, jsonBody: { error: "Your sign-in is not valid. Sign in again." } };
}

export { ROLE_REFUSAL_MESSAGE, roleForbiddenResponse, roleRefusalDetail } from "./roleRefusal";

export function forbiddenResponse(detail?: string): HttpResponseInit {
  return {
    status: 403,
    jsonBody: {
      error: "Forbidden — this action requires additional permissions.",
      details: detail,
    },
  };
}

// 503 for "we couldn't determine your permissions right now" — a transient
// failure of the role lookup, NOT an authorization denial. Distinct from 403 so
// the client retries (react-query treats non-connection 5xx as retryable) and
// recovers, instead of showing the user an unresolvable "no permission" error.
// Wording deliberately avoids connection/timeout keywords so the frontend's
// isConnectionError() classifier doesn't suppress the retry.
export function serviceUnavailableResponse(): HttpResponseInit {
  return {
    status: 503,
    headers: { "Retry-After": "1" },
    jsonBody: { error: "Service temporarily unavailable — please retry." },
  };
}

// Second arg accepts either a raw Error/unknown (preferred — preserves the
// stack for Sentry) or a string (legacy). Either way we capture to Sentry so
// no 500 escapes silently.
export function errorResponse(message: string, errorOrDetails?: unknown): HttpResponseInit {
  // Same gate jwt.ts / rolesForRequest use — checking only the env flag would
  // let a deployment with the flag accidentally set leak raw error detail to
  // clients. isDevOverrideEnabled() also requires local Development.
  const isDev = isDevOverrideEnabled();

  if (errorOrDetails instanceof Error) {
    Sentry.captureException(errorOrDetails, { extra: { context: message } });
  } else if (errorOrDetails !== undefined) {
    Sentry.captureException(new Error(message), {
      extra: { details: String(errorOrDetails) },
    });
  } else {
    Sentry.captureException(new Error(message));
  }

  const details =
    errorOrDetails instanceof Error
      ? errorOrDetails.message
      : errorOrDetails === undefined
        ? undefined
        : String(errorOrDetails);

  return {
    status: 500,
    jsonBody: isDev && details ? { error: message, details } : { error: message },
  };
}

// ── Identity extraction ──────────────────────────────────────────────────────
// Decodes the JWT payload without signature verification. Handlers no longer
// pass this token to Azure SQL, so SQL does not verify it for us any more.
// It's safe here because every call site sits behind requireRole /
// rolesForRequest, which run verifyEntraToken on this same token before any
// decoded claim is trusted — that's the trust anchor. Never use these decoders
// to make an authorization decision on their own.

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const payload = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = payload.padEnd(
      payload.length + ((4 - (payload.length % 4)) % 4),
      "=",
    );
    const json = Buffer.from(padded, "base64").toString("utf8");
    return JSON.parse(json);
  } catch {
    return null;
  }
}

export function oidFromToken(token: string): string | null {
  const payload = decodeJwtPayload(token);
  const oid = payload?.oid;
  return typeof oid === "string" ? oid : null;
}

export function userInfoFromToken(token: string): { name: string; email: string } | null {
  const payload = decodeJwtPayload(token);
  if (!payload) return null;
  const name = typeof payload.name === "string" ? payload.name : null;
  const email =
    typeof payload.preferred_username === "string"
      ? payload.preferred_username
      : typeof payload.upn === "string"
        ? payload.upn
        : null;
  if (!name || !email) return null;
  return { name, email };
}

// Display name only. Unlike userInfoFromToken this doesn't require an email
// claim — used for attribution columns where the name alone is enough. Carries
// the same "unverified decode" caveat as oidFromToken above.
export function nameFromToken(token: string): string | null {
  const payload = decodeJwtPayload(token);
  const name = payload?.name;
  return typeof name === "string" ? name : null;
}

// Roles come only from dbo.AppUsers (below). The old X-App-Token path read
// Entra app-role claims nobody maintains and had no callers (SEC-13); any
// X-App-Token header an old client still sends is ignored.

// ── Role lookup: cache + in-flight dedup ──────────────────────────────────────
// Every authorised request resolves the caller's role from dbo.AppUsers over the
// shared service connection. A single page load fires many requests for the SAME
// user (oid), which used to stampede the one tedious connection concurrently;
// collisions there were swallowed into [] and surfaced as spurious 403s. So we:
//   1. de-dupe concurrent lookups for the same oid onto one in-flight query, and
//   2. cache the result briefly so follow-up navigation skips the DB entirely.
// A *failed* lookup is never cached and is re-thrown (RoleLookupError) so the
// caller answers a retryable 5xx instead of failing closed to a 403.

export class RoleLookupError extends Error {
  readonly cause: unknown;
  constructor(oid: string, cause: unknown) {
    super(`Role lookup failed for oid ${oid}`);
    this.name = "RoleLookupError";
    this.cause = cause;
  }
}

// Short TTL: long enough to absorb a page-load burst plus a few seconds of
// navigation, short enough that a role change propagates quickly.
const ROLE_CACHE_TTL_MS = 30_000;
const _roleCache = new Map<string, { roles: string[]; expiresAt: number }>();
const _roleInflight = new Map<string, Promise<string[]>>();

/** Test-only: drop cached/in-flight role lookups so cases don't bleed together. */
export function clearRoleCache(): void {
  _roleCache.clear();
  _roleInflight.clear();
}

async function queryRolesForOid(oid: string): Promise<string[]> {
  let connection;
  try {
    connection = await createServiceConnection();
    const rows = await executeQuery(
      connection,
      `SELECT Role FROM dbo.AppUsers WHERE EntraOid = @Oid AND IsActive = 1`,
      [{ name: "Oid", type: TYPES.NVarChar, value: oid }],
    );
    const role = rows[0]?.Role as string | null | undefined;
    return role ? [role.toLowerCase()] : [];
  } catch (err) {
    // Do NOT return [] — indistinguishable from "user has no role" and yields a
    // misleading, unrecoverable 403. Surface it so requireRole answers 503.
    throw new RoleLookupError(oid, err);
  } finally {
    if (connection) closeConnection(connection);
  }
}

function lookupRolesForOid(oid: string): Promise<string[]> {
  const cached = _roleCache.get(oid);
  if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.roles);

  const existing = _roleInflight.get(oid);
  if (existing) return existing;

  const promise = queryRolesForOid(oid)
    .then((roles) => {
      // Only successful lookups are cached — a thrown failure leaves no entry,
      // so the next request retries rather than serving a stale/empty result.
      _roleCache.set(oid, { roles, expiresAt: Date.now() + ROLE_CACHE_TTL_MS });
      return roles;
    })
    .finally(() => {
      _roleInflight.delete(oid);
    });

  _roleInflight.set(oid, promise);
  return promise;
}

export async function rolesForRequest(request: HttpRequest, options: { throwOnKeyFetch?: boolean } = {}): Promise<string[]> {
  try {
    return (await resolveCaller(request)).roles;
  } catch (err) {
    // Keys unreachable: no roles read, nobody let through (as before). requireRole and registerSelf answer 503 instead.
    if (err instanceof KeyFetchError && !options.throwOnKeyFetch) return [];
    throw err;
  }
}

/** `authenticated` is false for a missing, unverifiable or oid-less token (nothing to look roles up for). */
async function resolveCaller(request: HttpRequest): Promise<{ authenticated: boolean; roles: string[] }> {
  // Gate the X-Dev-Roles bypass on the same conditions jwt.ts uses for
  // signature-skipping (switch on, local Development, not Azure-hosted).
  // Sharing isDevOverrideEnabled() keeps the two from drifting apart.
  if (isDevOverrideEnabled()) {
    const header = request.headers.get("x-dev-roles");
    if (header) {
      const roles = header
        .split(",")
        .map((r) => r.trim().toLowerCase())
        .filter(Boolean);
      if (roles.length > 0) {
        console.warn(
          `[auth] DEV ROLE OVERRIDE active — using roles [${roles.join(", ")}] from X-Dev-Roles header`,
        );
        return { authenticated: true, roles };
      }
    }
  }

  const sqlToken = extractToken(request);
  if (!sqlToken) return { authenticated: false, roles: [] };

  // Verify signature, expiry, issuer and audience against the tenant's JWKS
  // before trusting the `oid` claim. SQL would reject a forged token at the
  // DB layer, but here we look the user up via a service connection — SQL
  // never sees this token, so we must verify it ourselves.
  const payload = await verifyEntraTokenStrict(sqlToken, acceptedAudiences());
  if (!payload) return { authenticated: false, roles: [] };
  const oid = typeof payload.oid === "string" ? payload.oid : null;
  if (!oid) return { authenticated: false, roles: [] };

  // Cached + de-duped; throws RoleLookupError on a transient lookup failure
  // rather than swallowing it into [] (which would read as a 403).
  return { authenticated: true, roles: await lookupRolesForOid(oid) };
}

/**
 * Verifies the caller's SQL bearer token and returns their identity from the
 * verified payload (`oid`, display name, email).
 *
 * Use this for write paths that establish identity but talk to the DB via a
 * *service* connection — e.g. registerSelf, which stamps an `EntraOid` onto a
 * pre-invited row. In those paths Azure SQL never validates the user's token
 * for us, so decoding it unverified (oidFromToken/userInfoFromToken) would let
 * a forged token claim someone else's row. Verifying the signature here is the
 * only thing preventing that privilege escalation.
 *
 * Returns null if the token is missing, fails verification, or lacks the
 * claims we need — callers should treat null as "reject" (401).
 */
export async function verifiedIdentityFromRequest(
  request: HttpRequest,
  options: { throwOnKeyFetch?: boolean } = {},
): Promise<{ oid: string; name: string; email: string } | null> {
  const token = extractToken(request);
  if (!token) return null;

  // throwOnKeyFetch: a caller that can answer 503 (registerSelf) gets KeyFetchError instead of a null that reads as 401.
  const payload = options.throwOnKeyFetch
    ? await verifyEntraTokenStrict(token, acceptedAudiences())
    : await verifyEntraToken(token, acceptedAudiences());
  if (!payload || typeof payload.oid !== "string") return null;

  const name = typeof payload.name === "string" ? payload.name : null;
  const email =
    typeof payload.preferred_username === "string"
      ? payload.preferred_username
      : typeof payload.upn === "string"
        ? payload.upn
        : null;
  if (!name || !email) return null;

  return { oid: payload.oid, name, email };
}

/**
 * The caller's bearer token claims after full verification (signature, expiry,
 * issuer, audience), or null. The money gate (src/moneyGate.ts) reads
 * `auth_time` and `amr` from here; keep it on the same audience as
 * rolesForRequest. Both token kinds carry them: an app-scoped v2 token has
 * `amr`/`auth_time` when the SPA requests the scope for the same account.
 */
export async function verifiedRequestClaims(request: HttpRequest): Promise<Record<string, unknown> | null> {
  const token = extractToken(request);
  if (!token) return null;
  return verifyEntraToken(token, acceptedAudiences());
}

/**
 * Returns null if the caller has at least one of the required roles,
 * or a 403 HttpResponseInit otherwise. Callers should early-return on the
 * non-null result.
 *
 * Role hierarchy applied here so call sites don't have to enumerate every
 * superset role:
 *   - `admin` satisfies every check.
 *   - `director` satisfies every non-admin-only check (anything operational),
 *     so it satisfies a `cfo` check too.
 *   - `cfo` sits between accounts_manager and director: it satisfies any
 *     `accounts_manager` or `accounts` check.
 *   - `facilities_manager` satisfies any `facilities` check.
 *   - `accounts_manager`   satisfies any `accounts` check.
 *   - `user` is the baseline tier — satisfied by ANY caller with an assigned,
 *     active role. Only Pending / no-role accounts (empty roles) fail it, so a
 *     call site can gate on `[AppRole.USER]` to mean "any authenticated app
 *     user" without enumerating every operational role.
 */
/**
 * Whether these roles pass a requireRole gate on `allowed`, by the hierarchy
 * described on requireRole. Pure, so the who-can-do-what table
 * (action-roles.ts) works out each action's roles by the same rule.
 */
export function rolesPassGate(roles: readonly string[], allowed: readonly AppRole[]): boolean {
  if (roles.includes(AppRole.ADMIN)) return true;
  // Baseline tier: any assigned, active role satisfies a [USER] gate.
  if (allowed.includes(AppRole.USER) && roles.length > 0) return true;
  if (roles.includes(AppRole.DIRECTOR) && allowed.some((r) => r !== AppRole.ADMIN)) return true;
  if (roles.includes(AppRole.CFO) && (allowed.includes(AppRole.ACCOUNTS_APPROVAL) || allowed.includes(AppRole.ACCOUNTS))) {
    return true;
  }
  if (roles.includes(AppRole.FACILITIES_APPROVAL) && allowed.includes(AppRole.FACILITIES)) return true;
  if (roles.includes(AppRole.ACCOUNTS_APPROVAL) && allowed.includes(AppRole.ACCOUNTS)) return true;
  return roles.some((r) => allowed.includes(r as AppRole));
}

export async function requireRole(
  request: HttpRequest,
  allowed: readonly AppRole[],
): Promise<HttpResponseInit | null> {
  let roles: string[];
  let authenticated: boolean;
  try {
    ({ authenticated, roles } = await resolveCaller(request));
  } catch (err) {
    // The role lookup itself failed (transient DB/connection), or the signing keys could not be fetched (SES-8) —
    // distinct from "user has no role" or "token invalid". Fail to a retryable 503, never a misleading 401/403.
    Sentry.captureException(err, { extra: { context: err instanceof KeyFetchError ? "requireRole key fetch" : "requireRole role lookup" } });
    return serviceUnavailableResponse();
  }

  // Access log (S10): sampled and deferred, never awaited. Roles are non-empty
  // only for a token rolesForRequest verified (or the dev override, which
  // cannot run in Production), so the decoded oid is trusted.
  const bearer = extractToken(request);
  noteAccess(request, bearer ? oidFromToken(bearer) : null, roles);

  if (!authenticated) return invalidTokenResponse();
  if (rolesPassGate(roles, allowed)) return null;

  return roleForbiddenResponse(`Required role: ${allowed.join(" | ")}. Have: ${roles.join(", ") || "(none)"}`, request);
}
