import { app, type HttpRequest, type HttpResponseInit, type InvocationContext } from "@azure/functions";
import { TYPES } from "tedious";
import {
  beginTransaction,
  closeConnection,
  commitTransaction,
  createRequestConnection,
  createServiceRequestConnection,
  executeQuery,
  rollbackTransaction,
} from "../db";
import {
  AppRole,
  errorResponse,
  extractToken,
  requireRole,
  rolesForRequest,
  serviceUnavailableResponse,
  unauthorizedResponse,
  verifiedIdentityFromRequest,
  verifiedRequestClaims,
} from "../auth";
import { KeyFetchError } from "../jwt";
import { ACTION_ROLES } from "../action-roles";
import { needsSecondPerson } from "../roleGrants";
import { requestRoleGrant } from "./roleGrants";
import { noteSignIn } from "../access/accessEvents";
import { clientAddress } from "../access/clientIp";
import { record } from "../ledger";
import { ledgerUserActor } from "../ledger/actor";
import { checkRateLimit, checkSignInRateLimit } from "../rateLimit";
import { tooManyRequests } from "../rateLimitResponse";
import { Sentry } from "../sentry";
import { errorMessage } from "../errorMessage";

// ── GET /api/getAppUsers ──────────────────────────────────────────────────────
// Returns the active users for pickers and the Users page. Admins and directors are also
// sent the pending invitees (EntraOid null, status 'pending'); the frontend's useAppUsers
// drops those before any picker sees them, and only the Users page shows them.
// Requires any authenticated caller. Deactivated people are listed only when a caller who may manage users
// (admin, director) asks with ?includeInactive=1, so the Users page can give access back; every row says isActive.

const VIEW_USERS_ROLES = [
  AppRole.ADMIN,
  AppRole.DIRECTOR,
  AppRole.FACILITIES,
  AppRole.FACILITIES_APPROVAL,
  AppRole.ACCOUNTS,
  AppRole.ACCOUNTS_APPROVAL,
  // The CFO creates and reassigns jobs (viewJobs/editJobs), so she needs the people list for the assignee picker.
  AppRole.CFO,
] as const;

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function getAppUsers(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();
  const roleCheck = await requireRole(request, VIEW_USERS_ROLES);
  if (roleCheck) return roleCheck;

  const callerRoles = await rolesForRequest(request);
  const canManage =
    callerRoles.includes(AppRole.ADMIN) || callerRoles.includes(AppRole.DIRECTOR);

  // Opt-in, and only for the roles that may manage users: for anyone else the flag is ignored.
  const includeInactive = canManage && request.query?.get("includeInactive") === "1";

  const callerOid = canManage ? ((await verifiedIdentityFromRequest(request).catch(() => null))?.oid ?? "") : "";

  let connection;
  try {
    connection = await createRequestConnection(token);

    const rows = canManage
      ? await executeQuery(
          connection,
          `SELECT u.UserID, u.DisplayName, u.Email, u.Role, u.InvitedAt, u.IsActive,
                  CASE WHEN u.EntraOid IS NULL THEN 'pending' ELSE 'active' END AS Status,
                  g.GrantID, g.RequestedRole, g.RequestedByName, g.RequestedAt,
                  CASE WHEN g.RequestedByOid = @CallerOid THEN 1 ELSE 0 END AS RequestedByMe,
                  CASE WHEN u.EntraOid IS NOT NULL AND u.EntraOid = @CallerOid THEN 1 ELSE 0 END AS IsMe
           FROM dbo.AppUsers u
           LEFT JOIN dbo.PendingRoleGrants g ON g.TargetUserID = u.UserID AND g.Status = N'pending'
           WHERE (u.IsActive = 1 OR @IncludeInactive = 1)
           ORDER BY Status DESC, u.DisplayName ASC`,
          [
            { name: "CallerOid", type: TYPES.NVarChar, value: callerOid },
            { name: "IncludeInactive", type: TYPES.Bit, value: includeInactive },
          ],
        )
      : await executeQuery(
          connection,
          `SELECT UserID, DisplayName, Email, Role
           FROM dbo.AppUsers
           WHERE IsActive = 1 AND EntraOid IS NOT NULL
           ORDER BY DisplayName ASC`,
        );

    return {
      status: 200,
      jsonBody: {
        users: rows.map((r) => ({
          id: r.UserID as number,
          displayName: r.DisplayName as string,
          email: r.Email as string,
          role: (r.Role as string | null) ?? null,
          isActive: r.IsActive !== false,
          status: canManage ? (r.Status as "active" | "pending") : "active",
          invitedAt: canManage ? ((r.InvitedAt as string | null) ?? null) : null,
          pendingGrant:
            canManage && r.GrantID != null
              ? {
                  canConfirm: !r.RequestedByMe && !r.IsMe,
                  grantId: r.GrantID as number,
                  requestedAt: (r.RequestedAt as string | null) ?? null,
                  requestedByMe: Boolean(r.RequestedByMe),
                  requestedByName: r.RequestedByName as string,
                  role: r.RequestedRole as string,
                }
              : null,
        })),
      },
    };
  } catch (error: unknown) {
    const message = errorMessage(error);
    context.error("getAppUsers failed:", message);
    return errorResponse("Failed to fetch users", message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── POST /api/upsertAppUser ───────────────────────────────────────────────────
// Create or update an AppUser. Admin only (ACTION_ROLES.manageUsers).
// INSERT body: { email, displayName?, role?, isActive? }
// UPDATE body: { userId, role?, isActive? } — Email/DisplayName/EntraOid are
// immutable after the row exists; only Role and IsActive can change.

const MANAGE_USER_ROLES = ACTION_ROLES.manageUsers.gate;
const VALID_ROLES = new Set(Object.values(AppRole));

// Admin is the only caller who reaches this handler now; the check below stays as defence in depth.
// Separation of duties: a director could otherwise mint a second director or
// cfo identity and approve their own proposals. Only admin assigns, changes or
// deactivates these roles. Mirrored in the frontend capability map (roles.ts).
const ADMIN_ONLY_ROLES: ReadonlySet<string> = new Set([AppRole.ADMIN, AppRole.DIRECTOR, AppRole.CFO]);
const ADMIN_ONLY_ROLES_MESSAGE = "Only admins can assign or edit the admin, director and cfo roles";

/** Whether a member account (not a B2B guest or an app) presents these claims. */
export function isMemberUserClaims(claims: Record<string, unknown>): boolean {
  // acct: "0" member, "1" guest. idtyp: "user" | "app". Both optional claims.
  if (claims.acct === "1" || claims.acct === 1) return false;
  if (claims.idtyp !== undefined && claims.idtyp !== "user") return false;
  return true;
}

interface UpsertAppUserBody {
  userId?: number;
  displayName?: string;
  email?: string;
  role?: string | null;
  isActive?: boolean;
}

export async function upsertAppUser(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  const token = extractToken(request);
  if (!token) return unauthorizedResponse();
  const roleCheck = await requireRole(request, MANAGE_USER_ROLES);
  if (roleCheck) return roleCheck;

  // Identity must come from the verified token — audit rows and self-edit
  // checks rely on a trusted OID, not an unverified body/header value.
  const identity = await verifiedIdentityFromRequest(request);
  if (!identity) return unauthorizedResponse();
  const callerOid = identity.oid;

  const rl = checkRateLimit(`upsertAppUser:${callerOid}`, { limit: 30, windowMs: 60_000 });
  if (!rl.allowed) {
    return tooManyRequests(rl.retryAfterMs);
  }

  const callerRoles = await rolesForRequest(request);
  const callerIsAdmin = callerRoles.includes(AppRole.ADMIN);

  let connection;
  try {
    const body = (await request.json()) as UpsertAppUserBody;
    const { userId, role, isActive } = body ?? {};

    // The activation ledger row compares this value, so a string like "false" must not reach it.
    if (isActive !== undefined && isActive !== null && typeof isActive !== "boolean") {
      return { status: 400, jsonBody: { error: "isActive must be true or false" } };
    }

    if (role !== undefined && role !== null) {
      if (!VALID_ROLES.has(role as AppRole)) {
        return { status: 400, jsonBody: { error: `Invalid role: ${role}` } };
      }
      if (ADMIN_ONLY_ROLES.has(role) && !callerIsAdmin) {
        return { status: 403, jsonBody: { error: ADMIN_ONLY_ROLES_MESSAGE } };
      }
    }

    connection = await createServiceRequestConnection();

    // Resolve caller display name for audit log.
    const callerRows = await executeQuery(
      connection,
      `SELECT UserID, DisplayName FROM dbo.AppUsers WHERE EntraOid = @Oid`,
      [{ name: "Oid", type: TYPES.NVarChar, value: callerOid }],
    );
    const callerDisplayName =
      (callerRows[0]?.DisplayName as string | undefined) ?? "Unknown";
    // Who the decision ledger records as having changed the role.
    const ledgerActor = ledgerUserActor({
      name: identity.name || callerDisplayName,
      roles: callerRoles,
      userId: (callerRows[0]?.UserID as number | undefined) ?? null,
    });

    if (userId) {
      // UPDATE path — only Role and IsActive are mutable. Reject any request
      // that tries to rewrite Email/DisplayName/EntraOid post-creation.
      if (body.email !== undefined || body.displayName !== undefined) {
        return {
          status: 400,
          jsonBody: { error: "Email and displayName are immutable after creation" },
        };
      }

      const oldRows = await executeQuery(
        connection,
        `SELECT Role, Email, EntraOid, IsActive FROM dbo.AppUsers WHERE UserID = @UserID`,
        [{ name: "UserID", type: TYPES.Int, value: userId }],
      );
      if (oldRows.length === 0) {
        return { status: 404, jsonBody: { error: "User not found" } };
      }
      const oldRole       = (oldRows[0].Role     as string | null | undefined) ?? null;
      const targetEmail   = (oldRows[0].Email    as string | undefined) ?? "";
      const targetOid     = (oldRows[0].EntraOid as string | null | undefined) ?? null;
      const oldActive     = oldRows[0].IsActive !== false;

      if (oldRole !== null && ADMIN_ONLY_ROLES.has(oldRole) && !callerIsAdmin) {
        return { status: 403, jsonBody: { error: ADMIN_ONLY_ROLES_MESSAGE } };
      }

      if (targetOid && targetOid === callerOid) {
        return { status: 403, jsonBody: { error: "Cannot edit your own account" } };
      }

      // An omitted role leaves the role as it is; an explicit null clears it.
      const requestedRole = role === undefined ? oldRole : role;
      // REV-08: switching a deactivated director, CFO or admin back on restores the privileged role, so it
      // takes a second person like any other grant: the account stays off until it is confirmed.
      const reactivating = !oldActive && isActive === true;
      // SECA-02 / D5: a move to director, cfo or admin waits for a second person; until then the person keeps the role they have.
      const grantPending = needsSecondPerson(reactivating ? null : oldRole, requestedRole);
      const newRole = grantPending ? oldRole : requestedRole;
      // An edit that omits isActive leaves the account as it is; defaulting to
      // true here used to reactivate a deactivated account on every role change.
      const newActive = grantPending && reactivating ? oldActive : (isActive ?? oldActive);

      // Never leave the app without an active admin.
      if (oldRole === AppRole.ADMIN && oldActive && (!newActive || requestedRole !== AppRole.ADMIN)) {
        const others = await executeQuery(
          connection,
          `SELECT COUNT(*) AS Remaining FROM dbo.AppUsers
           WHERE Role = @Admin AND IsActive = 1 AND UserID <> @UserID`,
          [
            { name: "Admin",  type: TYPES.NVarChar, value: AppRole.ADMIN },
            { name: "UserID", type: TYPES.Int,      value: userId },
          ],
        );
        if (((others[0]?.Remaining as number | undefined) ?? 0) < 1) {
          return { status: 409, jsonBody: { error: "Cannot deactivate or demote the last active admin" } };
        }
      }

      // The role or activation change, its UserRoleAudit row and its ledger rows
      // commit or roll back together: no ledger row, no decision.
      let pendingGrantId: number | null = null;
      await beginTransaction(connection);
      try {
        await executeQuery(
          connection,
          `UPDATE dbo.AppUsers
           SET Role     = @Role,
               IsActive = @IsActive
           WHERE UserID = @UserID`,
          [
            { name: "UserID",   type: TYPES.Int,      value: userId },
            { name: "Role",     type: TYPES.NVarChar, value: newRole },
            { name: "IsActive", type: TYPES.Bit,      value: newActive },
          ],
        );

        // REV-08: any role or activation change makes an older pending request out of date.
        if (!grantPending && (newRole !== oldRole || newActive !== oldActive)) {
          await executeQuery(
            connection,
            `UPDATE dbo.PendingRoleGrants SET Status = N'superseded', DecidedAt = SYSUTCDATETIME() WHERE TargetUserID = @UserID AND Status = N'pending'`,
            [{ name: "UserID", type: TYPES.Int, value: userId }],
          );
        }

        if (grantPending && requestedRole) {
          pendingGrantId = await requestRoleGrant(connection, {
            actor: ledgerActor,
            callerName: callerDisplayName,
            callerOid,
            previousRole: oldRole,
            requestedRole,
            targetUserId: userId,
          });
        }

        // Write audit and ledger rows only if role actually changed.
        if (newRole !== oldRole) {
          await executeQuery(
            connection,
            `INSERT INTO dbo.UserRoleAudit
               (ChangedByOid, ChangedByDisplayName, TargetUserID, TargetEmail, OldRole, NewRole)
             VALUES
               (@ChangedByOid, @ChangedByDisplayName, @TargetUserID, @TargetEmail, @OldRole, @NewRole)`,
            [
              { name: "ChangedByOid",         type: TYPES.NVarChar, value: callerOid },
              { name: "ChangedByDisplayName",  type: TYPES.NVarChar, value: callerDisplayName },
              { name: "TargetUserID",          type: TYPES.Int,      value: userId },
              { name: "TargetEmail",           type: TYPES.NVarChar, value: targetEmail },
              { name: "OldRole",               type: TYPES.NVarChar, value: oldRole },
              { name: "NewRole",               type: TYPES.NVarChar, value: newRole },
            ],
          );
          await record(connection, {
            action: "user.role_change",
            actor: ledgerActor,
            after: { role: newRole },
            before: { role: oldRole },
            subject: { id: userId, type: "app_user" },
          });
        }
        // UserRoleAudit stays role-only; activation changes live in the ledger.
        if (newActive !== oldActive) {
          await record(connection, {
            action: "user.activation_change",
            actor: ledgerActor,
            after: { isActive: newActive },
            before: { isActive: oldActive },
            subject: { id: userId, type: "app_user" },
          });
        }
        await commitTransaction(connection);
      } catch (err) {
        await rollbackTransaction(connection).catch(() => {});
        throw err;
      }

      return pendingGrantId === null
        ? { status: 200, jsonBody: { userId } }
        : { status: 202, jsonBody: { pendingGrant: { grantId: pendingGrantId, role: requestedRole }, userId } };
    }

    // INSERT path — pre-invite (no OID until the user logs in via registerSelf).
    const rawEmail = body.email;
    if (!rawEmail || !rawEmail.trim()) {
      return { status: 400, jsonBody: { error: "email is required" } };
    }
    const email = rawEmail.trim().toLowerCase();
    if (!EMAIL_REGEX.test(email)) {
      return { status: 400, jsonBody: { error: "invalid email" } };
    }

    const dupRows = await executeQuery(
      connection,
      // Indexed by UX_AppUsers_Email_Active (migration 079). Email is already
      // lowercased by the caller (line 237); the column-side LOWER() that
      // previously wrapped this comparison blocked the index seek.
      `SELECT 1 AS Hit FROM dbo.AppUsers WHERE Email = @Email AND IsActive = 1`,
      [{ name: "Email", type: TYPES.NVarChar, value: email }],
    );
    if (dupRows.length > 0) {
      return { status: 409, jsonBody: { error: "email already in use" } };
    }

    const displayName = body.displayName?.trim() || email;

    // P5-1: someone deactivated earlier keeps their row (and its EntraOid, which is unique). A second row for
    // them would collide with it when they sign in, so a re-invite switches the existing row back on.
    const inactiveRows = await executeQuery(
      connection,
      `SELECT TOP (1) UserID, Role FROM dbo.AppUsers
        WHERE Email = @Email AND IsActive = 0
        ORDER BY CASE WHEN EntraOid IS NULL THEN 1 ELSE 0 END, UserID DESC`,
      [{ name: "Email", type: TYPES.NVarChar, value: email }],
    );
    const reinvite = inactiveRows[0] as { UserID: number; Role: string | null } | undefined;
    const previousRole = reinvite ? (reinvite.Role ?? null) : null;

    // The invite, its UserRoleAudit row and its ledger row commit or roll back
    // together: no ledger row, no decision.
    let newUserId: number;
    // SECA-02 / D5: an invite that names director, cfo or admin starts with no role, and the role waits for a second person.
    const inviteGrantPending = needsSecondPerson(null, role);
    const invitedRole = inviteGrantPending ? null : (role ?? null);
    let invitedGrantId: number | null = null;
    await beginTransaction(connection);
    try {
      if (reinvite) {
        newUserId = reinvite.UserID;
        await executeQuery(
          connection,
          `UPDATE dbo.AppUsers
              SET IsActive = 1, Role = @Role, InvitedByOid = @InvitedByOid, InvitedAt = SYSUTCDATETIME()
            WHERE UserID = @UserID AND IsActive = 0`,
          [
            { name: "UserID",       type: TYPES.Int,      value: newUserId },
            { name: "Role",         type: TYPES.NVarChar, value: invitedRole },
            { name: "InvitedByOid", type: TYPES.NVarChar, value: callerOid },
          ],
        );
        // An older pending request was about a different state of this account.
        await executeQuery(
          connection,
          `UPDATE dbo.PendingRoleGrants SET Status = N'superseded', DecidedAt = SYSUTCDATETIME() WHERE TargetUserID = @UserID AND Status = N'pending'`,
          [{ name: "UserID", type: TYPES.Int, value: newUserId }],
        );
        await record(connection, {
          action: "user.activation_change",
          actor: ledgerActor,
          after: { isActive: true, reinvited: true },
          before: { isActive: false },
          subject: { id: newUserId, type: "app_user" },
        });
      } else {
        const inserted = await executeQuery(
          connection,
          `INSERT INTO dbo.AppUsers (DisplayName, Email, EntraOid, Role, InvitedByOid, InvitedAt)
           OUTPUT INSERTED.UserID
           VALUES (@DisplayName, @Email, NULL, @Role, @InvitedByOid, SYSUTCDATETIME())`,
          [
            { name: "DisplayName",  type: TYPES.NVarChar, value: displayName },
            { name: "Email",        type: TYPES.NVarChar, value: email },
            { name: "Role",         type: TYPES.NVarChar, value: invitedRole },
            { name: "InvitedByOid", type: TYPES.NVarChar, value: callerOid },
          ],
        );
        newUserId = inserted[0].UserID as number;
      }

      if (inviteGrantPending && role) {
        invitedGrantId = await requestRoleGrant(connection, {
          actor: ledgerActor,
          callerName: callerDisplayName,
          callerOid,
          previousRole: null,
          requestedRole: role,
          targetUserId: newUserId,
        });
      }

      // Audit log for the initial role assignment.
      if (invitedRole !== previousRole) {
        await executeQuery(
          connection,
          `INSERT INTO dbo.UserRoleAudit
             (ChangedByOid, ChangedByDisplayName, TargetUserID, TargetEmail, OldRole, NewRole)
           VALUES
             (@ChangedByOid, @ChangedByDisplayName, @TargetUserID, @TargetEmail, @OldRole, @NewRole)`,
          [
            { name: "ChangedByOid",         type: TYPES.NVarChar, value: callerOid },
            { name: "ChangedByDisplayName",  type: TYPES.NVarChar, value: callerDisplayName },
            { name: "TargetUserID",          type: TYPES.Int,      value: newUserId },
            { name: "TargetEmail",           type: TYPES.NVarChar, value: email },
            { name: "OldRole",               type: TYPES.NVarChar, value: previousRole },
            { name: "NewRole",               type: TYPES.NVarChar, value: invitedRole },
          ],
        );
        await record(connection, {
          action: "user.role_change",
          actor: ledgerActor,
          after: { role: invitedRole },
          before: { role: previousRole },
          subject: { id: newUserId, type: "app_user" },
        });
      }
      await commitTransaction(connection);
    } catch (err) {
      await rollbackTransaction(connection).catch(() => {});
      throw err;
    }

    return invitedGrantId === null
      ? { status: 201, jsonBody: { userId: newUserId } }
      : { status: 202, jsonBody: { pendingGrant: { grantId: invitedGrantId, role }, userId: newUserId } };
  } catch (error: unknown) {
    const message = errorMessage(error);
    context.error("upsertAppUser failed:", message);
    return errorResponse("Failed to upsert user", message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

// ── POST /api/registerSelf ────────────────────────────────────────────────────
// Registers / syncs the caller into AppUsers.
// No role required — any authenticated user can call this.
// Three-way lookup: OID match → email match (pre-invite) → new pending user.

export async function registerSelf(
  request: HttpRequest,
  context: InvocationContext,
): Promise<HttpResponseInit> {
  // Verify the token signature before trusting any identity claim. This path
  // writes the EntraOid→role mapping via a service connection, so Azure SQL
  // never validates the caller's token for us — an unverified decode would let
  // a forged token claim a pre-invited row (privilege escalation).
  let identity;
  try {
    identity = await verifiedIdentityFromRequest(request, { throwOnKeyFetch: true });
  } catch (err) {
    if (err instanceof KeyFetchError) return serviceUnavailableResponse();
    throw err;
  }
  if (!identity) return unauthorizedResponse();
  const { oid, name, email: rawEmail } = identity;

  // Limits count only verified callers (SEC-10): an anonymous flood naming the
  // office's IP can no longer sign the whole office out.
  const rl = checkSignInRateLimit(oid, clientAddress(request) ?? "unknown");
  if (!rl.allowed) {
    // The bucket's kind only: never the oid, the address or the token.
    context.warn(`registerSelf refused: ${rl.bucket} sign-in limit reached`);
    return tooManyRequests(rl.retryAfterMs);
  }

  const email = rawEmail.trim().toLowerCase();
  if (!EMAIL_REGEX.test(email)) {
    return { status: 400, jsonBody: { error: "invalid email" } };
  }

  // Every sign-in goes to the access log (S10); deferred, never awaited.
  noteSignIn(request, oid);

  let connection;
  try {
    connection = await createServiceRequestConnection();

    // Step 1: existing user matched by OID (returning user).
    const byOid = await executeQuery(
      connection,
      `SELECT UserID, Role FROM dbo.AppUsers WHERE EntraOid = @Oid AND IsActive = 1`,
      [{ name: "Oid", type: TYPES.NVarChar, value: oid }],
    );
    if (byOid.length > 0) {
      // Email is set at invite or first registration only. preferred_username
      // is mutable, and the director-reply check trusts the stored address.
      const { UserID, Role } = byOid[0] as { UserID: number; Role: string | null };
      return { status: 200, jsonBody: { accessHints: true, userId: UserID, role: Role ?? null } };
    }

    // A deactivated person keeps their row and its EntraOid (unique), so a new row would collide with it.
    // They have no access: say so, never a 500 (P5-1). An admin switches the account back on or re-invites.
    const deactivated = await executeQuery(
      connection,
      `SELECT TOP (1) UserID FROM dbo.AppUsers WHERE EntraOid = @Oid AND IsActive = 0`,
      [{ name: "Oid", type: TYPES.NVarChar, value: oid }],
    );
    if (deactivated.length > 0) {
      return {
        status: 403,
        jsonBody: { code: "no_access", error: "Your account does not have access to Floorplan. Ask an admin to switch it back on." },
      };
    }

    // Step 2: pre-invited user matched by email (first login after admin invite).
    const byEmail = await executeQuery(
      connection,
      // Indexed by UX_AppUsers_Email_Active (migration 079). Email is already
      // lowercased by the caller (line 338).
      `SELECT UserID, Role, DisplayName FROM dbo.AppUsers
       WHERE Email = @Email AND EntraOid IS NULL AND IsActive = 1`,
      [{ name: "Email", type: TYPES.NVarChar, value: email }],
    );
    if (byEmail.length > 1) {
      Sentry.captureMessage("ambiguous pre-invite", {
        level: "error",
        extra: { email, count: byEmail.length },
      });
      return {
        status: 409,
        jsonBody: { error: "ambiguous pre-invite — contact admin" },
      };
    }
    if (byEmail.length === 1) {
      // A pre-invite is claimed by a member account only: a guest's
      // preferred_username is neither verified nor unique to them.
      const claims = await verifiedRequestClaims(request);
      if (!claims) return unauthorizedResponse();
      if (!isMemberUserClaims(claims)) {
        Sentry.captureMessage("pre-invite claim refused: not a member account", {
          level: "warning",
          extra: { email },
        });
        return {
          status: 403,
          jsonBody: { error: "This invite can only be claimed by a member account — contact admin" },
        };
      }
      const { UserID, Role, DisplayName } = byEmail[0] as {
        UserID: number;
        Role: string | null;
        DisplayName: string | null;
      };
      const existingName = (DisplayName ?? "").trim();
      // Only adopt the token's display name when the pre-invite row didn't
      // carry one — never stomp an admin-typed name.
      if (existingName.length === 0) {
        await executeQuery(
          connection,
          `UPDATE dbo.AppUsers
           SET EntraOid = @Oid, DisplayName = @DisplayName
           WHERE UserID = @UserID`,
          [
            { name: "Oid",         type: TYPES.NVarChar, value: oid },
            { name: "DisplayName", type: TYPES.NVarChar, value: name },
            { name: "UserID",      type: TYPES.Int,      value: UserID },
          ],
        );
      } else {
        await executeQuery(
          connection,
          `UPDATE dbo.AppUsers SET EntraOid = @Oid WHERE UserID = @UserID`,
          [
            { name: "Oid",    type: TYPES.NVarChar, value: oid },
            { name: "UserID", type: TYPES.Int,      value: UserID },
          ],
        );
      }
      return { status: 200, jsonBody: { accessHints: true, userId: UserID, role: Role ?? null } };
    }

    // Step 3: completely new user — create pending record (no role yet).
    const inserted = await executeQuery(
      connection,
      `INSERT INTO dbo.AppUsers (DisplayName, Email, EntraOid)
       OUTPUT INSERTED.UserID
       VALUES (@DisplayName, @Email, @Oid)`,
      [
        { name: "DisplayName", type: TYPES.NVarChar, value: name },
        { name: "Email",       type: TYPES.NVarChar, value: email },
        { name: "Oid",         type: TYPES.NVarChar, value: oid },
      ],
    );
    return {
      status: 200,
      jsonBody: { accessHints: true, userId: inserted[0].UserID as number, role: null },
    };
  } catch (error: unknown) {
    const message = errorMessage(error);
    context.error("registerSelf failed:", message);
    return errorResponse("Failed to register user", message);
  } finally {
    if (connection) closeConnection(connection);
  }
}

app.http("getAppUsers",   { methods: ["GET"],  authLevel: "anonymous", handler: getAppUsers });
app.http("upsertAppUser", { methods: ["POST"], authLevel: "anonymous", handler: upsertAppUser });
app.http("registerSelf",  { methods: ["POST"], authLevel: "anonymous", handler: registerSelf });
