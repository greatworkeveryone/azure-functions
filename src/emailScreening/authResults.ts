// Reads the stored Authentication-Results text (Emails.AuthenticationResults) back into facts: what SPF,
// DKIM and DMARC said, which domains they were about, where replies go and whether the last hop was
// encrypted. The text is written by src/email/sender-auth.ts (the topmost Authentication-Results header, or
// Exchange's internal-sender stamp) and, when EMAIL_SCREENING_HEADERS is on, src/email/headerFacts.ts.
// Only the first Authentication-Results line counts, as in sender-auth.ts: a sender can plant a fake one lower down.

import { HEADER_FACT_PREFIXES } from "../email/headerFacts";

export type AuthVerdict = "pass" | "fail" | "softfail" | "neutral" | "none" | "temperror" | "permerror" | "other";

export interface AuthFacts {
  /** The text held anything to read at all. */
  recorded: boolean;
  /** Exchange stamped the mail as sent by someone inside the organisation. */
  internal: boolean;
  dkim: AuthVerdict | null;
  dkimDomain: string | null;
  /** Domains named by the sender's own DKIM-Signature headers, when captured. */
  dkimSignatureDomains: string[];
  dmarc: AuthVerdict | null;
  dmarcFromDomain: string | null;
  spf: AuthVerdict | null;
  /** SPF as the receiving server's Received-SPF header said it, when captured. */
  receivedSpf: AuthVerdict | null;
  replyTo: string[];
  /** true: encrypted; false: plain; null: not captured or not clear. */
  tls: boolean | null;
}

const VERDICTS: readonly string[] = ["pass", "fail", "softfail", "neutral", "none", "temperror", "permerror"];

function verdict(raw: string | undefined): AuthVerdict | null {
  if (raw === undefined) return null;
  const word = raw.toLowerCase();
  return VERDICTS.includes(word) ? (word as AuthVerdict) : "other";
}

function method(clauses: string[], name: string): { result: AuthVerdict | null; clause: string } {
  const clause = clauses.find((c) => new RegExp(`^${name}=`, "i").test(c)) ?? "";
  return { clause, result: verdict(new RegExp(`^${name}=([^\\s;]+)`, "i").exec(clause)?.[1]) };
}

const prefixed = (lines: string[], prefix: string): string | null => {
  const line = lines.find((l) => l.startsWith(prefix));
  return line === undefined ? null : line.slice(prefix.length).trim();
};

export function readAuthResults(text: string | null | undefined): AuthFacts {
  const empty: AuthFacts = {
    dkim: null, dkimDomain: null, dkimSignatureDomains: [], dmarc: null, dmarcFromDomain: null, internal: false,
    receivedSpf: null, recorded: false, replyTo: [], spf: null, tls: null,
  };
  if (!text || text.trim() === "") return empty;
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "");

  const internal = lines.some((l) => /^x-ms-exchange-organization-authas:\s*internal$/i.test(l));
  // The first Authentication-Results header, including any folded continuation lines, up to the next header.
  const start = lines.findIndex((l) => /^authentication-results:/i.test(l));
  let end = start + 1;
  while (start >= 0 && end < lines.length && !/^(?:authentication-results|x-[a-z-]+):/i.test(lines[end])) end++;
  const topAuth = start >= 0 ? lines.slice(start, end).join(" ") : undefined;
  const clauses = (topAuth ?? "")
    .replace(/^authentication-results:\s*/i, "")
    .split(";")
    .map((c) => c.replace(/\([^)]*\)/g, " ").trim());

  const spf = method(clauses, "spf");
  const dkim = method(clauses, "dkim");
  const dmarc = method(clauses, "dmarc");

  const tlsRaw = prefixed(lines, HEADER_FACT_PREFIXES.tls);
  const replyRaw = prefixed(lines, HEADER_FACT_PREFIXES.replyTo);
  const dkimDomains = prefixed(lines, HEADER_FACT_PREFIXES.dkimDomains);
  const receivedSpf = prefixed(lines, HEADER_FACT_PREFIXES.spf);

  return {
    dkim: dkim.result,
    dkimDomain: /\bheader\.(?:d|i)=@?([^\s;]+)/i.exec(dkim.clause)?.[1]?.toLowerCase().replace(/^.*@/, "") ?? null,
    dkimSignatureDomains: dkimDomains ? dkimDomains.split(/\s+/).filter((d) => d !== "") : [],
    dmarc: dmarc.result,
    dmarcFromDomain: /\bheader\.from=([^\s;]+)/i.exec(dmarc.clause)?.[1]?.toLowerCase() ?? null,
    internal,
    receivedSpf: verdict(receivedSpf?.split(/\s+/)[0]),
    recorded: true,
    replyTo: replyRaw ? replyRaw.split(",").map((a) => a.trim().toLowerCase()).filter((a) => a !== "") : [],
    spf: spf.result,
    tls: tlsRaw === "yes" ? true : tlsRaw === "no" ? false : null,
  };
}
