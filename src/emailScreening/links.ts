// Finding the links in an email, in plain code. Two shapes are read: HTML anchors (<a href>) and text
// bodies, where Exchange writes "words <https://host/path>" or the address on its own. A link is parsed
// as a string with `new URL`, which never touches the network. Nothing in this file, or anywhere in
// screening, opens, follows or looks up a link.

import { isIpHost, asciiHost, hasPunycode, hostScripts, registrableDomain, SHORTENER_DOMAINS } from "./domains";
import { hasInvisible, hasBidi, normalise, stripInvisible } from "./text";

export interface FoundLink {
  /** The host as the link says it, ASCII (punycode) form; "" when the link has none. */
  host: string;
  /** The address the link goes to, as written (invisible characters kept, so they can be reported). */
  href: string;
  /** Hidden or reordering characters in the address itself. */
  hiddenCharacters: boolean;
  /** An address written as http/https with a user part before an @ (http://good.com@evil.com/). */
  hasUserInfo: boolean;
  /** The scheme in lower case; "" when none could be read. */
  scheme: string;
  /** The words shown for the link; null for a bare address. */
  text: string | null;
}

/** Links given the full set of checks. */
export const FULL_CHECK_LINKS = 60;
/** Links read at all; each gets the cheap danger-level checks. Past this, the cap itself is a finding. */
const MAX_LINKS = 500;
const MAX_HREF = 2048;
const ANCHOR_RE = /<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a\s*>/gi;
const MARKDOWN_RE = /\[([^\]\n]{1,300})\]\(\s*<?([^)\s>]+)>?\s*\)/g;
// "visible words <https://target>" and "visible words (https://target)": how plain-text conversion shows an anchor.
const TEXT_ANCHOR_RE = /([^\s<>()][^<>()\n]{0,200}?)\s*[<(]\s*((?:https?|hxxps?|ftp):\/\/[^\s<>()]+|www\.[^\s<>()]+)\s*[>)]/gi;
const BARE_RE = /(?:\b(?:https?|hxxps?|ftp):\/\/|\bwww\.)[^\s<>"'`)\]}]+/gi;
const SCHEME_RE = /^\s*([a-z][a-z0-9+.-]*):/i;
const TAGS_RE = /<[^>]*>/g;

function decodeEntities(text: string): string {
  return text
    .replace(/&amp;/gi, "&").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&quot;/gi, '"').replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => safeCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => safeCodePoint(parseInt(d, 10)));
}

function safeCodePoint(n: number): string {
  return Number.isInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
}

/** De-obfuscate "hxxp" and make a bare www. address a URL, so it parses. */
function toUrlText(raw: string): string {
  const trimmed = raw.trim().replace(/[.,;:!?]+$/, "");
  const unhidden = trimmed.replace(/^hxxp/i, "http").replace(/\[\.\]/g, ".");
  return /^www\./i.test(unhidden) ? `http://${unhidden}` : unhidden;
}

function describe(href: string, text: string | null): FoundLink {
  const clipped = href.slice(0, MAX_HREF);
  // Browsers drop tabs and line breaks anywhere in an address and leading control characters or spaces, so a
  // scheme split as "java<tab>script:" still runs as javascript:. Read it the way a browser would.
  const rawScheme = SCHEME_RE.exec(stripInvisible(clipped).replace(/[\t\n\r]/g, "").replace(/^[\u0000-\u0020]+/, ""))?.[1]?.toLowerCase() ?? "";
  const scheme = rawScheme.replace(/^hxxp/, "http");
  const hiddenCharacters = hasInvisible(clipped) || hasBidi(clipped);
  const cleaned = toUrlText(stripInvisible(clipped));
  let host = "";
  let hasUserInfo = false;
  if (scheme === "http" || scheme === "https" || scheme === "ftp" || /^www\./i.test(clipped.trim())) {
    try {
      const url = new URL(cleaned);
      host = asciiHost(url.hostname);
      hasUserInfo = url.username !== "" || url.password !== "";
    } catch {
      // A link that does not parse has no host; the caller still sees its scheme and text.
      host = "";
    }
  }
  return { hasUserInfo, hiddenCharacters, host, href: clipped, scheme: scheme === "" && host !== "" ? "http" : scheme, text };
}

function stripTags(html: string): string {
  return decodeEntities(html.replace(TAGS_RE, " ")).replace(/\s+/g, " ").trim();
}

export interface ExtractedLinks {
  links: FoundLink[];
  /** There were more links than were read. */
  truncated: boolean;
}

/** The first links in the subject and body (at most 500), each once, and whether there were more. Never fetches anything. */
export function extractLinkSet(body: string | null | undefined): ExtractedLinks {
  const links: FoundLink[] = [];
  let truncated = false;
  if (!body) return { links, truncated };
  const text = body.replace(/\[\.\]|\(\.\)|\[dot\]/gi, ".");
  const seen = new Set<string>();
  const add = (href: string, text: string | null) => {
    const key = `${href}\u0000${text ?? ""}`;
    if (seen.has(key)) return;
    if (links.length >= MAX_LINKS) {
      truncated = true;
      return;
    }
    seen.add(key);
    links.push(describe(decodeEntities(href), text === null ? null : text.slice(0, 300)));
  };

  let rest = text;
  rest = rest.replace(ANCHOR_RE, (_, a: string | undefined, b: string | undefined, c: string | undefined, inner: string) => {
    add(a ?? b ?? c ?? "", stripTags(inner));
    return " ";
  });
  rest = rest.replace(MARKDOWN_RE, (_, label: string, target: string) => {
    add(target, label);
    return " ";
  });
  rest = rest.replace(TEXT_ANCHOR_RE, (_, label: string, target: string) => {
    add(target, label.trim());
    return " ";
  });
  for (const match of rest.matchAll(BARE_RE)) add(match[0], null);
  return { links, truncated };
}

/** The first 60 links in the subject and body, each once. Never fetches anything. */
export function extractLinks(body: string | null | undefined): FoundLink[] {
  return extractLinkSet(body).links.slice(0, FULL_CHECK_LINKS);
}

// A host-looking token in the words shown: "www.randazzo.properties", "pay.example.com/login". The tail is
// letters (a public suffix) so "3.5 m" and "e.g." do not read as hosts.
const SHOWN_HOST_RE = /(?:https?:\/\/)?((?:[a-z0-9\u00a1-\uffff](?:[a-z0-9\u00a1-\uffff-]*[a-z0-9\u00a1-\uffff])?\.)+[a-z\u00a1-\uffff]{2,24})(?=$|[\s/:?#),.;!])/i;

/** The host a link's visible words claim, ASCII form, or null when the words name no host. */
export function shownHost(text: string | null): string | null {
  if (text === null) return null;
  const match = SHOWN_HOST_RE.exec(stripInvisible(text).normalize("NFKC"));
  if (!match) return null;
  const host = asciiHost(match[1]);
  return host === "" || isIpHost(host) ? null : host;
}

export interface LinkFacts {
  isIp: boolean;
  isShortener: boolean;
  mixedScript: boolean;
  nonLatin: boolean;
  punycode: boolean;
  /** Registrable domain of the host. */
  registrable: string;
}

export function linkFacts(link: FoundLink): LinkFacts {
  const host = link.host;
  if (host === "") return { isIp: false, isShortener: false, mixedScript: false, nonLatin: false, punycode: false, registrable: "" };
  const scripts = hostScripts(host);
  return {
    isIp: isIpHost(host),
    isShortener: SHORTENER_DOMAINS.has(registrableDomain(host)),
    mixedScript: scripts.mixed,
    nonLatin: scripts.nonLatin,
    punycode: hasPunycode(host),
    registrable: registrableDomain(host),
  };
}

/** Scheme text for matching: lower case, look-alikes folded. */
export const schemeOf = (link: FoundLink): string => normalise(link.scheme);
