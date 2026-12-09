// Extra header facts for inbound screening (U4). Exchange already hands Graph the whole header block; of it
// only the Authentication-Results lines were kept (sender-auth.ts). Screening also needs where replies go,
// what the sender's DKIM signatures say, SPF as the receiving server wrote it, and whether the last hop was
// encrypted. They are written as extra lines after the authentication lines of Emails.AuthenticationResults,
// in the fixed shapes below, and read back by src/emailScreening/authResults.ts. No new column.
//
// Opt-in: EMAIL_SCREENING_HEADERS must equal "true". Unset, the stored text is byte for byte what it was before
// this file existed. Pure: no I/O, and nothing here fetches or sends anything.

import type { MessageHeader } from "./sender-auth";

export const HEADER_FACT_PREFIXES = {
  dkimDomains: "X-Floorplan-DKIM-Domains: ",
  replyTo: "X-Floorplan-Reply-To: ",
  spf: "X-Floorplan-Received-SPF: ",
  tls: "X-Floorplan-Transport-TLS: ",
} as const;

const SUMMARY_MAX = 2000;
const ADDRESS_MAX = 320;
const MAX_REPLY_TO = 5;
const MAX_DKIM_DOMAINS = 5;
const MAX_DKIM_HEADERS = 20;
const DOMAIN_MAX = 253;
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** Each fact line is built from whole items up to this length. */
const LINE_MAX = 300;
/** All the extra lines together, newlines included. They are what is dropped when the column is short. */
const EXTRAS_MAX = 400;

export function headerFactsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.EMAIL_SCREENING_HEADERS === "true";
}

const named = (headers: readonly MessageHeader[], name: string): string[] =>
  headers.filter((h) => h.name.trim().toLowerCase() === name).map((h) => h.value.trim());

// Printable ASCII only: these lines are data and are read back by a parser, never shown raw.
const clean = (text: string): string => text.replace(/[^\x20-\x7e]/g, "").replace(/\s+/g, " ").trim();

/** Whole items joined by `sep` while the line stays within LINE_MAX; an item that does not fit is dropped. */
function fit(prefix: string, items: readonly string[], sep: string): string | null {
  let line = prefix;
  let count = 0;
  for (const item of items) {
    const next = count === 0 ? `${line}${item}` : `${line}${sep}${item}`;
    if (next.length > LINE_MAX) continue;
    line = next;
    count += 1;
  }
  return count > 0 ? line : null;
}

function replyToLine(headers: readonly MessageHeader[]): string | null {
  const found = named(headers, "reply-to").flatMap((value) => value.match(/[^\s<>",;()]+@[^\s<>",;()]+/g) ?? []);
  const addresses = [...new Set(found.map((a) => clean(a).toLowerCase().slice(0, ADDRESS_MAX)))].slice(0, MAX_REPLY_TO);
  return fit(HEADER_FACT_PREFIXES.replyTo, addresses, ", ");
}

/** A hostname as DNS allows it: at most 253 characters, letters, digits and hyphens in labels of 1 to 63. Anything else is not a domain. */
function validDomain(value: string): boolean {
  return value.length > 0 && value.length <= DOMAIN_MAX && value.split(".").every((label) => LABEL_RE.test(label));
}

function dkimLine(headers: readonly MessageHeader[]): string | null {
  const domains = named(headers, "dkim-signature")
    .slice(0, MAX_DKIM_HEADERS)
    .map((value) => /(?:^|;)\s*d=([^;\s]{1,300})/i.exec(value)?.[1]?.toLowerCase().replace(/\.$/, "") ?? "")
    .filter(validDomain);
  const unique = [...new Set(domains)].slice(0, MAX_DKIM_DOMAINS);
  return fit(HEADER_FACT_PREFIXES.dkimDomains, unique, " ");
}

function spfLine(headers: readonly MessageHeader[]): string | null {
  const first = named(headers, "received-spf")[0];
  const result = first ? /^([a-z]+)/i.exec(first)?.[1]?.toLowerCase() : undefined;
  return result ? `${HEADER_FACT_PREFIXES.spf}${result}` : null;
}

// Only the topmost Received header counts: it is the one this tenant's own edge wrote for the last hop, so the
// sender cannot forge it (they can forge lower ones). ESMTPS or a TLS version names an encrypted hop.
function tlsLine(headers: readonly MessageHeader[]): string | null {
  const top = named(headers, "received")[0];
  if (!top) return null;
  const encrypted = /\bwith\s+esmtps[a-z]*\b/i.test(top) || /\bTLS\d|\bversion=TLS|\busing\s+TLS/i.test(top);
  const plain = /\bwith\s+(e?smtp|local)\b/i.test(top);
  return `${HEADER_FACT_PREFIXES.tls}${encrypted ? "yes" : plain ? "no" : "unknown"}`;
}

/** The extra lines for one message, in a fixed order. Empty when the switch is off or the headers say nothing. */
export function headerFactLines(headers: readonly MessageHeader[], env: NodeJS.ProcessEnv = process.env): string[] {
  if (!headerFactsEnabled(env)) return [];
  return [replyToLine(headers), dkimLine(headers), spfLine(headers), tlsLine(headers)].filter((line): line is string => line !== null);
}

/**
 * The authentication summary with the extra lines after it, at most 2000 characters. The summary is never
 * shortened to make room: the extras are what get dropped, whole lines only, and never more than 400
 * characters of them, so what a sender writes in its headers cannot push the verdict out.
 */
export function withHeaderFacts(summary: string | null, lines: readonly string[]): string | null {
  if (lines.length === 0) return summary;
  const head = summary === null ? "" : summary.slice(0, SUMMARY_MAX);
  const kept: string[] = [];
  let extras = 0;
  for (const line of lines) {
    const cost = line.length + (kept.length > 0 || head !== "" ? 1 : 0);
    if (extras + cost > EXTRAS_MAX || head.length + extras + cost > SUMMARY_MAX) continue;
    kept.push(line);
    extras += cost;
  }
  if (kept.length === 0) return summary === null ? null : head;
  return head === "" ? kept.join("\n") : `${head}\n${kept.join("\n")}`;
}
