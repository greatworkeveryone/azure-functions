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

export function headerFactsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.EMAIL_SCREENING_HEADERS === "true";
}

const named = (headers: readonly MessageHeader[], name: string): string[] =>
  headers.filter((h) => h.name.trim().toLowerCase() === name).map((h) => h.value.trim());

// Printable ASCII only: these lines are data and are read back by a parser, never shown raw.
const clean = (text: string): string => text.replace(/[^\x20-\x7e]/g, "").replace(/\s+/g, " ").trim();

function replyToLine(headers: readonly MessageHeader[]): string | null {
  const found = named(headers, "reply-to").flatMap((value) => value.match(/[^\s<>",;()]+@[^\s<>",;()]+/g) ?? []);
  const addresses = [...new Set(found.map((a) => clean(a).toLowerCase().slice(0, ADDRESS_MAX)))].slice(0, MAX_REPLY_TO);
  return addresses.length > 0 ? `${HEADER_FACT_PREFIXES.replyTo}${addresses.join(", ")}` : null;
}

function dkimLine(headers: readonly MessageHeader[]): string | null {
  const domains = named(headers, "dkim-signature")
    .map((value) => /(?:^|;)\s*d=([a-z0-9.-]+)/i.exec(value)?.[1]?.toLowerCase() ?? "")
    .filter((d) => d !== "");
  const unique = [...new Set(domains)].slice(0, MAX_DKIM_DOMAINS);
  return unique.length > 0 ? `${HEADER_FACT_PREFIXES.dkimDomains}${unique.join(" ")}` : null;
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

/** The authentication summary with the extra lines after it, still at most 2000 characters. The extra lines are never cut mid-line. */
export function withHeaderFacts(summary: string | null, lines: readonly string[]): string | null {
  if (lines.length === 0) return summary;
  const tail = lines.join("\n");
  const room = SUMMARY_MAX - tail.length - 1;
  const head = summary === null ? "" : room > 0 ? summary.slice(0, room) : "";
  return head === "" ? tail.slice(0, SUMMARY_MAX) : `${head}\n${tail}`;
}
