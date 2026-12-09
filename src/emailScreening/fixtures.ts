// Shared test fixtures for screening: a small known world and a clean, authenticated email to vary.
// Test-only helper; nothing in the running app imports it.

import type { KnownWorld, ScreeningInput } from "./types";

export const WORLD: KnownWorld = {
  domains: new Set(["randazzo.properties", "acmeplumbing.com.au", "smithelectrical.com.au", "tenantco.com.au", "gmail.com"]),
  orgDomains: new Set(["randazzo.properties"]),
  parties: [
    { domains: ["randazzo.properties"], name: "Jane Citizen" },
    { domains: ["acmeplumbing.com.au"], name: "Acme Plumbing" },
  ],
  trustedLinkDomains: new Set(["microsoft.com"]),
};

const AUTH_PASS = "Authentication-Results: spf=pass smtp.mailfrom=acmeplumbing.com.au; dkim=pass header.d=acmeplumbing.com.au; dmarc=pass action=none header.from=acmeplumbing.com.au";

export function email(over: Partial<ScreeningInput> = {}): ScreeningInput {
  return {
    attachmentNames: [],
    authenticationResults: AUTH_PASS,
    body: "Hi, the quote for the leaking tap in level 2 is attached. Thanks, Acme.",
    fromAddress: "accounts@acmeplumbing.com.au",
    fromName: "Acme Plumbing",
    readerSuspicious: false,
    senderAuthenticated: true,
    source: "graph",
    subject: "Quote for job 1234",
    ...over,
  };
}

export const codes = (findings: readonly { code: string }[]): string[] => findings.map((f) => f.code);

/** Characters that are awkward to write in a source file, by name. */
export const CH = {
  cyrillicA: String.fromCodePoint(0x0430),
  cyrillicE: String.fromCodePoint(0x0435),
  cyrillicO: String.fromCodePoint(0x043e),
  greekO: String.fromCodePoint(0x03bf),
  rlo: String.fromCodePoint(0x202e),
  zwsp: String.fromCodePoint(0x200b),
  zwj: String.fromCodePoint(0x200d),
  lrm: String.fromCodePoint(0x200e),
  softHyphen: String.fromCodePoint(0x00ad),
};
