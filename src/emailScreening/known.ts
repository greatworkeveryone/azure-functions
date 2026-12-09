// Who the organisation deals with, read from its own records, for the look-alike and impersonation rules:
// the organisation's mail domains (ORG_EMAIL_DOMAINS), contractors, tenants and staff, plus two lists an
// administrator can extend without a deploy (EMAIL_SCREENING_KNOWN_DOMAINS, EMAIL_SCREENING_TRUSTED_LINK_DOMAINS,
// comma separated). Read only, cached for ten minutes. A table that cannot be read leaves the others in place:
// fewer known domains means fewer look-alikes caught, never an email blocked.

import type { Connection } from "tedious";
import { executeQuery } from "../db";
import { orgEmailDomains } from "../email/sender-auth";
import { parseAddress, registrableDomain } from "./domains";
import type { KnownParty, KnownWorld } from "./types";

const CACHE_MS = 10 * 60_000;
const ROW_LIMIT = 5_000;

// Links that need no comment: the places staff are sent by systems this organisation already uses.
const DEFAULT_TRUSTED_LINK_DOMAINS = [
  "microsoft.com", "office.com", "office365.com", "sharepoint.com", "live.com", "outlook.com", "microsoftonline.com",
  "teams.microsoft.com", "google.com", "gstatic.com", "xero.com", "myob.com", "abr.gov.au", "gov.au", "mybuildings.com.au",
];

function list(raw: string | undefined): string[] {
  return (raw ?? "").split(",").map((d) => registrableDomain(d.trim().toLowerCase())).filter((d) => d !== "");
}

interface Cached {
  at: number;
  world: KnownWorld;
}
let cache: Cached | null = null;

export function resetKnownWorldCache(): void {
  cache = null;
}


async function read(connection: Connection, sql: string, each: (row: Record<string, unknown>) => void): Promise<void> {
  try {
    for (const row of await executeQuery(connection, sql, [])) each(row);
  } catch (error) {
    // A table that is missing or unreadable only makes the known list shorter.
    console.warn(`[email-screening] known-party read failed: ${error instanceof Error ? error.message.slice(0, 120) : "error"}`);
  }
}

export function buildKnownWorld(env: NodeJS.ProcessEnv, records: { contractors: [string | null, string | null][]; staff: [string | null, string | null][]; tenants: [string | null, string | null][] }): KnownWorld {
  const org = orgEmailDomains(env).map((d) => registrableDomain(d));
  const domains = new Set<string>(org);
  const parties = new Map<string, Set<string>>();
  const note = (name: string | null, email: string | null, includeParty: boolean) => {
    const domain = parseAddress(email)?.domain;
    if (!domain) return;
    const registrable = registrableDomain(domain);
    domains.add(registrable);
    if (includeParty && name && name.trim() !== "") {
      const key = name.trim();
      const set = parties.get(key) ?? new Set<string>();
      set.add(registrable);
      parties.set(key, set);
    }
  };
  for (const [name, email] of records.contractors) note(name, email, true);
  for (const [name, email] of records.staff) note(name, email, true);
  for (const [name, email] of records.tenants) note(name, email, false);
  for (const extra of list(env.EMAIL_SCREENING_KNOWN_DOMAINS)) domains.add(extra);
  const knownParties: KnownParty[] = [...parties].map(([name, set]) => ({ domains: [...set], name }));
  return {
    domains,
    orgDomains: new Set(org),
    parties: knownParties,
    trustedLinkDomains: new Set([...DEFAULT_TRUSTED_LINK_DOMAINS, ...list(env.EMAIL_SCREENING_TRUSTED_LINK_DOMAINS)]),
  };
}

export async function loadKnownWorld(connection: Connection, now: number = Date.now(), env: NodeJS.ProcessEnv = process.env): Promise<KnownWorld> {
  if (cache !== null && now - cache.at < CACHE_MS && now >= cache.at) return cache.world;
  const contractors: [string | null, string | null][] = [];
  const staff: [string | null, string | null][] = [];
  const tenants: [string | null, string | null][] = [];
  const pair = (name: unknown, email: unknown): [string | null, string | null] => [typeof name === "string" ? name : null, typeof email === "string" ? email : null];

  await read(connection, `SELECT TOP (${ROW_LIMIT}) ContractorName, EmailAddress FROM dbo.Contractors WHERE Active = 1 AND EmailAddress IS NOT NULL`, (r) => contractors.push(pair(r.ContractorName, r.EmailAddress)));
  await read(connection, `SELECT TOP (${ROW_LIMIT}) DisplayName, Email FROM dbo.AppUsers WHERE IsActive = 1`, (r) => staff.push(pair(r.DisplayName, r.Email)));
  await read(connection, `SELECT TOP (${ROW_LIMIT}) LegalName, AccountsEmail, PrimaryContactEmail FROM dbo.Tenants WHERE ArchivedAt IS NULL`, (r) => {
    tenants.push(pair(r.LegalName, r.AccountsEmail));
    tenants.push(pair(r.LegalName, r.PrimaryContactEmail));
  });
  const world = buildKnownWorld(env, { contractors, staff, tenants });
  cache = { at: now, world };
  return world;
}
