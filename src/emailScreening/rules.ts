// The deterministic rules: everything screening decides without a model. Pure functions over one stored
// email and what Floorplan knows about the people it deals with. No clock, no network, no database. Each
// rule has tests, including the ways a sender would try to get past it (rules.test.ts, links.test.ts,
// domains.test.ts). A rule only ever adds a finding; nothing in screening can remove one.

import { readAttachmentFindings } from "./attachmentRules";
import { readAuthResults, type AuthFacts } from "./authResults";
import { asciiHost, FREE_MAIL_DOMAINS, hostScripts, isWithin, isIpHost, lookalikeOf, parseAddress, registrableDomain, unicodeHost } from "./domains";
import { findInstructionsForAi } from "./injection";
import { extractLinkSet, FULL_CHECK_LINKS, linkFacts, shownHost, type ExtractedLinks, type FoundLink } from "./links";
import { readRequests } from "./requests";
import { hasBidi, hasInvisible, normaliseLine, printable } from "./text";
import { DETAIL_MAX, MAX_FINDINGS, type Finding, type FindingCode, type FindingSeverity, type KnownWorld, type RulesResult, type ScreeningInput } from "./types";

const MAX_LINK_FINDINGS = 12;
const ODD_SCHEMES = new Set(["javascript", "data", "vbscript", "file", "blob", "ms-msdt", "search-ms"]);
const EMAIL_IN_NAME = /[^\s<>",;()]+@([^\s<>",;()]+)/;

class Collector {
  readonly findings: Finding[] = [];
  private readonly seen = new Set<string>();
  /** While set, at most `remaining` caution-or-worse findings are added, except that a danger is always added. Info never counts. */
  private budget: { hit: boolean; remaining: number } | null = null;
  /** A rule had more to say than was kept. */
  limitHit = false;

  withBudget(max: number, run: () => void): void {
    this.budget = { hit: false, remaining: max };
    try {
      run();
    } finally {
      if (this.budget.hit) this.limitHit = true;
      this.budget = null;
    }
  }

  add(code: FindingCode, severity: FindingSeverity, detail?: string | null): void {
    const clean = detail ? printable(detail, DETAIL_MAX) : null;
    const key = `${code}|${clean ?? ""}`;
    if (this.seen.has(key)) return;
    if (this.budget !== null && severity !== "info") {
      if (this.budget.remaining <= 0 && severity !== "danger") {
        this.budget.hit = true;
        return;
      }
      this.budget.remaining -= 1;
    }
    this.seen.add(key);
    this.findings.push({ code, detail: clean === "" ? null : clean, severity });
  }

  has(codes: readonly FindingCode[], atLeast: FindingSeverity = "caution"): boolean {
    const rank = { caution: 1, danger: 2, info: 0 } as const;
    return this.findings.some((f) => codes.includes(f.code) && rank[f.severity] >= rank[atLeast]);
  }
}

interface Context {
  auth: AuthFacts;
  fromDomain: string | null;
  links: ExtractedLinks;
  /** The domains on record that a look-alike is measured against, worked out once. */
  knownDomains: string[];
  /** Exchange vouched for the From address (DMARC pass, or an internal sender). */
  senderTrusted: boolean;
  world: KnownWorld;
}

const knownDomainList = (world: KnownWorld): string[] => [...world.domains].filter((d) => !FREE_MAIL_DOMAINS.has(d));
const isKnown = (host: string, world: KnownWorld): boolean => [...world.domains].some((d) => isWithin(host, d));

function checkSender(c: Collector, input: ScreeningInput, ctx: Context): void {
  const rawAddress = input.fromAddress ?? "";
  const rawName = input.fromName ?? "";
  if (hasBidi(rawAddress) || hasBidi(rawName)) c.add("sender_hidden_characters", "danger", "text-direction control characters in the sender");
  else if (hasInvisible(rawAddress) || hasInvisible(rawName)) c.add("sender_hidden_characters", "caution", "invisible characters in the sender");

  const domain = ctx.fromDomain;
  if (domain === null) return;
  if (isIpHost(domain)) {
    c.add("sender_ip_literal", "danger", domain);
    return;
  }
  const scripts = hostScripts(domain);
  const display = unicodeHost(domain);
  if (scripts.mixed) c.add("sender_homoglyph", "danger", `${display} (letters from more than one alphabet)`);
  else if (scripts.nonLatin || asciiHost(domain).split(".").some((l) => l.startsWith("xn--"))) c.add("sender_idn", "caution", display);

  if (FREE_MAIL_DOMAINS.has(registrableDomain(domain))) return;
  const imitates = lookalikeOf(domain, knownDomainList(ctx.world));
  if (imitates === null) return;
  // A look-alike domain can pass every authentication check: its owner really did send it. Always danger.
  const strong = imitates.kind === "homoglyph" || imitates.kind === "embedded_in_subdomains";
  if (strong) c.add("sender_homoglyph", "danger", `${display} imitates ${imitates.of}`);
  else c.add("sender_lookalike", "danger", `${display} is close to ${imitates.of}`);
}

function checkAuthentication(c: Collector, input: ScreeningInput, ctx: Context): void {
  const { auth } = ctx;
  if (input.source !== "graph") {
    c.add("auth_not_verified", "caution", "filed without a mail-server check");
    return;
  }
  if (auth.dmarc === "fail") c.add("auth_dmarc_fail", "danger", "DMARC failed");
  if (auth.spf === "fail" || auth.spf === "softfail" || auth.receivedSpf === "fail" || auth.receivedSpf === "softfail") {
    c.add("auth_spf_fail", ctx.senderTrusted || auth.dmarc === "pass" ? "info" : "caution", "SPF did not pass");
  }
  if (auth.tls === false) c.add("transport_unencrypted", "caution", "last hop was not encrypted");

  if (ctx.senderTrusted || auth.dmarc === "fail") return;
  if (!auth.recorded) {
    c.add("auth_not_recorded", "caution", "no result recorded");
  } else if (auth.dkim !== "pass" && auth.dmarc !== "pass") {
    c.add("auth_unsigned", "caution", `DKIM ${auth.dkim ?? "none"}, DMARC ${auth.dmarc ?? "none"}`);
  } else {
    c.add("auth_not_verified", "caution", "sender not verified");
  }
}

function checkReplyTo(c: Collector, ctx: Context): void {
  const from = ctx.fromDomain;
  if (from === null) return;
  const fromRegistrable = registrableDomain(from);
  for (const raw of ctx.auth.replyTo) {
    const reply = parseAddress(raw);
    if (reply === null) continue;
    const replyRegistrable = registrableDomain(reply.domain);
    if (replyRegistrable === fromRegistrable) continue;
    const free = FREE_MAIL_DOMAINS.has(replyRegistrable) && !FREE_MAIL_DOMAINS.has(fromRegistrable);
    const imitates = FREE_MAIL_DOMAINS.has(replyRegistrable) ? null : lookalikeOf(reply.domain, knownDomainList(ctx.world));
    const mixed = hostScripts(reply.domain).mixed;
    if (free || imitates !== null || mixed || !ctx.senderTrusted) c.add("reply_to_risky", "danger", `replies go to ${reply.domain}`);
    else c.add("reply_to_differs", "caution", `replies go to ${reply.domain}`);
  }
}

function checkDisplayName(c: Collector, input: ScreeningInput, ctx: Context): void {
  const name = input.fromName;
  if (!name) return;
  const flat = normaliseLine(name);
  const shown = EMAIL_IN_NAME.exec(name.normalize("NFKC"));
  if (shown && ctx.fromDomain !== null && registrableDomain(shown[1]) !== registrableDomain(ctx.fromDomain)) {
    c.add("display_name_address", "danger", `name shows ${shown[0]}`);
  }
  if (ctx.fromDomain === null) return;
  const sendsFromOwn = (domains: readonly string[]) => domains.some((d) => isWithin(ctx.fromDomain as string, d));
  const free = FREE_MAIL_DOMAINS.has(registrableDomain(ctx.fromDomain));

  for (const party of ctx.world.parties) {
    const partyName = normaliseLine(party.name);
    const wordCount = partyName.split(" ").filter((w) => w !== "").length;
    if (partyName.length < 6 || (wordCount < 2 && partyName.length < 8)) continue;
    const matches = flat === partyName || (flat.length <= partyName.length + 12 && new RegExp(`(?:^|[^a-z0-9])${partyName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:$|[^a-z0-9])`).test(flat));
    if (!matches || sendsFromOwn(party.domains)) continue;
    c.add("display_name_impersonation", free || !ctx.senderTrusted ? "danger" : "caution", `${party.name} is not writing from ${ctx.fromDomain}`);
    return;
  }

  // The organisation's own name on mail from somewhere else.
  for (const org of ctx.world.orgDomains) {
    const label = org.split(".")[0] ?? "";
    if (label.length >= 6 && flat.replace(/[^a-z0-9]/g, "").includes(label.replace(/[^a-z0-9]/g, "")) && !isWithin(ctx.fromDomain, org)) {
      c.add("display_name_impersonation", ctx.senderTrusted && !free ? "caution" : "danger", `uses the name ${label} but writes from ${ctx.fromDomain}`);
      return;
    }
  }
}

/** `full` runs every check; otherwise only the cheap danger-level ones (past the 60th link). */
function checkOneLink(c: Collector, link: FoundLink, ctx: Context, full: boolean): void {
  const label = link.host !== "" ? link.host : printable(link.href, 80);
  if (ODD_SCHEMES.has(link.scheme)) {
    c.add("link_odd_scheme", "danger", `${link.scheme}: link`);
    return;
  }
  if (link.hiddenCharacters) c.add("link_hidden_characters", "danger", label);
  if (link.host === "") return;
  if (link.hasUserInfo) c.add("link_userinfo", "danger", `${label} (an address that starts with someone else's name)`);
  const facts = linkFacts(link);
  if (facts.isIp) {
    c.add("link_raw_ip", "danger", label);
    return;
  }
  if (full && facts.isShortener) c.add("link_shortener", ctx.senderTrusted ? "caution" : "danger", label);
  if (facts.mixedScript) c.add("link_lookalike", "danger", `${unicodeHost(link.host)} (letters from more than one alphabet)`);
  else if (full && (facts.punycode || facts.nonLatin)) c.add("link_punycode", "caution", `${unicodeHost(link.host)} (${link.host})`);

  const known = isKnown(link.host, ctx.world) || [...ctx.world.trustedLinkDomains].some((d) => isWithin(link.host, d));
  const own = ctx.fromDomain !== null && registrableDomain(link.host) === registrableDomain(ctx.fromDomain);
  if (!known && !own && !FREE_MAIL_DOMAINS.has(facts.registrable)) {
    const imitates = lookalikeOf(link.host, ctx.knownDomains);
    if (imitates !== null) {
      c.add("link_lookalike", "danger", `${link.host} imitates ${imitates.of}`);
    }
  }

  const claimed = shownHost(link.text);
  if (claimed !== null && registrableDomain(claimed) !== facts.registrable) {
    c.add("link_text_mismatch", "danger", `shows ${claimed} but goes to ${link.host}`);
  }
  if (full && !known && !own) c.add("link_unfamiliar", ctx.senderTrusted ? "info" : "caution", link.host);
}

function checkLinks(c: Collector, ctx: Context): void {
  const { links, truncated } = ctx.links;
  c.withBudget(MAX_LINK_FINDINGS, () => {
    links.forEach((link, index) => checkOneLink(c, link, ctx, index < FULL_CHECK_LINKS));
  });
  if (truncated || links.length > FULL_CHECK_LINKS) c.limitHit = true;
}

function checkAttachments(c: Collector, input: ScreeningInput): void {
  for (const finding of readAttachmentFindings(input.attachmentNames)) {
    const detail = `${finding.name} (.${finding.extension || "?"})`;
    const map = {
      archive: ["attachment_archive", "caution"],
      double_extension: ["attachment_double_extension", "danger"],
      hidden_characters: ["attachment_hidden_characters", "danger"],
      macro: ["attachment_macro", "caution"],
      risky: ["attachment_risky", "danger"],
      web_page: ["attachment_web_page", "caution"],
    } as const;
    const [code, severity] = map[finding.verdict];
    c.add(code, severity, detail);
  }
}

function checkRequests(c: Collector, input: ScreeningInput, ctx: Context): void {
  const texts = [input.subject, input.body];
  const facts = readRequests(texts);
  const hasLink = ctx.links.links.length > 0;
  const known = ctx.fromDomain !== null && isKnown(ctx.fromDomain, ctx.world);
  if (facts.codeRequest) c.add("code_request", "danger", "asks for a code or for a sign-in to be approved");
  if (facts.codePresent) c.add("code_present", "caution", "contains a one-time code");
  if (facts.credentialRequest) c.add("credential_request", hasLink || !ctx.senderTrusted ? "danger" : "caution", "asks for a password or a sign-in");
  if (facts.bankChange) c.add("bank_details_change", "caution", "says bank details have changed");
  if (facts.bankDetailsPresent) c.add("bank_details_present", ctx.senderTrusted && known ? "info" : "caution", "bank account details in the message");
}

function checkInstructions(c: Collector, input: ScreeningInput): void {
  const hits = findInstructionsForAi([input.subject, input.body, input.fromName, ...input.attachmentNames]);
  const strong = hits.filter((h) => h.strength === "strong").map((h) => h.rule);
  const weak = hits.filter((h) => h.strength === "weak").map((h) => h.rule);
  if (strong.length > 0) c.add("ai_instructions_strong", "danger", strong.join(", "));
  if (weak.length > 0) c.add("ai_instructions", "caution", weak.join(", "));
}

/** All deterministic findings for one email, most serious first, at most 25. */
export function runRules(input: ScreeningInput, world: KnownWorld): RulesResult {
  const auth = readAuthResults(input.authenticationResults);
  const from = parseAddress(input.fromAddress);
  const fromDomain = from?.domain ?? null;
  const internalSender = auth.internal && fromDomain !== null && [...world.orgDomains].some((d) => isWithin(fromDomain, d));
  const senderTrusted = input.source === "graph" && (input.senderAuthenticated === true || internalSender);
  const links = extractLinkSet(`${input.subject ?? ""}\n${input.body ?? ""}`);
  const ctx: Context = { auth, fromDomain, knownDomains: knownDomainList(world), links, senderTrusted, world };
  const c = new Collector();

  if (from === null) c.add("auth_not_verified", "caution", "no sender address");
  checkSender(c, input, ctx);
  checkAuthentication(c, input, ctx);
  checkReplyTo(c, ctx);
  checkDisplayName(c, input, ctx);
  checkLinks(c, ctx);
  checkAttachments(c, input);
  checkRequests(c, input, ctx);
  checkInstructions(c, input);
  if (input.readerSuspicious) c.add("reader_flagged", "caution", "the existing mail reader flagged it");

  // A limit that hid part of the email is itself a warning: padding must not be a way to hide a finding. With a
  // request for a code or a bank-details change in what was read, it is a danger.
  if (input.bodyTruncated === true) c.limitHit = true;

  const rank: Record<FindingSeverity, number> = { danger: 0, caution: 1, info: 2 };
  const order = (list: Finding[]) => [...list].sort((a, b) => rank[a.severity] - rank[b.severity]);
  const warnings = order(c.findings.filter((f) => f.severity !== "info"));
  if (warnings.length > MAX_FINDINGS - 1) c.limitHit = true;
  if (c.limitHit) {
    const request = c.findings.some((f) => f.code === "bank_details_change" || f.code === "code_request");
    c.add("screening_limit_reached", request ? "danger" : "caution", "more than could be read or kept: the rest was not checked");
  }

  // Changed bank details alongside any other warning sign is how invoice fraud looks.
  if (c.findings.some((f) => f.code === "bank_details_change") && c.findings.some((f) => f.severity !== "info" && !["bank_details_change", "bank_details_present"].includes(f.code))) {
    const at = c.findings.findIndex((f) => f.code === "bank_details_change");
    c.findings[at] = { ...c.findings[at], severity: "danger" };
  }

  // Warnings are kept before anything else (the limit finding is always among them); information fills what room is left.
  const all = order(c.findings);
  const kept = all.filter((f) => f.severity !== "info").slice(0, MAX_FINDINGS);
  const info = all.filter((f) => f.severity === "info").slice(0, MAX_FINDINGS - kept.length);
  return { findings: [...kept, ...info] };
}
