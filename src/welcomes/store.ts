// Which form factors a person has already been welcomed on (dbo.UserWelcomes,
// migration 203). The person is found by the verified token's object id, never by
// anything the client sends. The first WelcomedAt is never overwritten.

import { TYPES, type Connection } from "tedious";
import { executeQuery } from "../db";

export const FORM_FACTORS = ["desktop", "phone", "tablet"] as const;
export type FormFactor = (typeof FORM_FACTORS)[number];

export function isFormFactor(value: unknown): value is FormFactor {
  return typeof value === "string" && (FORM_FACTORS as readonly string[]).includes(value);
}

const oidParam = (oid: string) => ({ name: "Oid", type: TYPES.NVarChar, value: oid });

type Row = { FormFactor: string | null };

/** Sorted form factors the person has been welcomed on; null when no active user has this sign-in. */
export async function readWelcomes(connection: Connection, oid: string): Promise<string[] | null> {
  // LEFT JOIN: a person who was never welcomed still yields one row (FormFactor NULL), so
  // "no welcomes yet" and "no such user" stay distinguishable.
  const rows = (await executeQuery(
    connection,
    `SELECT w.FormFactor FROM dbo.AppUsers u
     LEFT JOIN dbo.UserWelcomes w ON w.UserID = u.UserID
     WHERE u.EntraOid = @Oid AND u.IsActive = 1
     ORDER BY w.FormFactor`,
    [oidParam(oid)],
  )) as Row[];
  if (rows.length === 0) return null;
  return rows.map((r) => r.FormFactor).filter((f): f is string => typeof f === "string");
}

/** Records the form factor (insert-if-not-exists) and returns the person's list; null when no active user has this sign-in. */
export async function markWelcomed(connection: Connection, oid: string, formFactor: FormFactor): Promise<string[] | null> {
  await executeQuery(
    connection,
    `INSERT INTO dbo.UserWelcomes (UserID, FormFactor)
     SELECT u.UserID, @FormFactor FROM dbo.AppUsers u
     WHERE u.EntraOid = @Oid AND u.IsActive = 1
       AND NOT EXISTS (SELECT 1 FROM dbo.UserWelcomes w WHERE w.UserID = u.UserID AND w.FormFactor = @FormFactor)`,
    [{ name: "FormFactor", type: TYPES.NVarChar, value: formFactor }, oidParam(oid)],
  );
  return readWelcomes(connection, oid);
}
