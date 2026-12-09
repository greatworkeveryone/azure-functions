// Text hygiene for screening. Mail is hostile input: invisible characters, right-to-left overrides and
// lookalike letters are how a human reader and a pattern match are made to disagree. Everything the rules
// match against goes through `normalise` first; what is shown goes through `printable`.

/** Zero-width, joiner, word-joiner, soft hyphen, BOM, Mongolian vowel separator and similar. */
export const INVISIBLE_RE = /[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180E\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0]/g;
/** Bidirectional overrides, embeddings and isolates: text that renders in a different order from how it reads. */
export const BIDI_RE = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/;
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

export const hasInvisible = (text: string): boolean => new RegExp(INVISIBLE_RE.source).test(text);
export const hasBidi = (text: string): boolean => BIDI_RE.test(text);
export const stripInvisible = (text: string): string => text.replace(INVISIBLE_RE, "");

// Letters from other scripts that are drawn like Latin ones, and a few look-alike digits and marks.
const CONFUSABLES: Record<string, string> = {
  // Cyrillic
  "а": "a", "в": "b", "е": "e", "з": "3", "к": "k", "м": "m", "н": "h", "о": "o", "р": "p", "с": "c", "т": "t", "у": "y", "х": "x",
  "ѕ": "s", "і": "i", "ї": "i", "ј": "j", "ԁ": "d", "ӏ": "l", "һ": "h", "ԛ": "q", "ԝ": "w", "ɡ": "g", "ө": "o", "ѵ": "v",
  "А": "a", "В": "b", "Е": "e", "К": "k", "М": "m", "Н": "h", "О": "o", "Р": "p", "С": "c", "Т": "t", "Х": "x", "У": "y", "І": "i", "Ј": "j", "Ѕ": "s",
  // Greek
  "α": "a", "β": "b", "γ": "y", "ε": "e", "ι": "i", "κ": "k", "ν": "v", "ο": "o", "ρ": "p", "τ": "t", "υ": "u", "χ": "x", "ω": "w",
  "Α": "a", "Β": "b", "Ε": "e", "Η": "h", "Ι": "i", "Κ": "k", "Μ": "m", "Ν": "n", "Ο": "o", "Ρ": "p", "Τ": "t", "Χ": "x", "Υ": "y", "Ζ": "z",
  // Armenian, Hebrew, Cherokee, and other single look-alikes
  "ս": "u", "ո": "n", "օ": "o", "ց": "g", "ʼ": "'", "ǀ": "l", "ו": "l", "ℓ": "l", "ꓲ": "l",
};

/** NFKC, invisible characters out, look-alike letters mapped to Latin, lower case. For matching, never for display. */
export function normalise(text: string): string {
  const folded = stripInvisible(text.normalize("NFKC"));
  let out = "";
  for (const ch of folded) out += CONFUSABLES[ch] ?? ch;
  return out.toLowerCase();
}

/** `normalise`, with runs of white space made one space. */
export const normaliseLine = (text: string): string => normalise(text).replace(/\s+/g, " ").trim();

/** Printable, single-line, bounded: fit to show or to store as a finding's detail. */
export function printable(text: string, max: number): string {
  const clean = stripInvisible(text).replace(CONTROL_RE, " ").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

export type Script = "latin" | "cyrillic" | "greek" | "armenian" | "hebrew" | "arabic" | "han" | "kana" | "hangul" | "other";

/** The scripts the letters of a word are drawn from. Digits, hyphens and dots belong to no script. */
export function scriptsOf(word: string): Set<Script> {
  const found = new Set<Script>();
  for (const ch of word) {
    if (/\p{Script=Latin}/u.test(ch)) found.add("latin");
    else if (/\p{Script=Cyrillic}/u.test(ch)) found.add("cyrillic");
    else if (/\p{Script=Greek}/u.test(ch)) found.add("greek");
    else if (/\p{Script=Armenian}/u.test(ch)) found.add("armenian");
    else if (/\p{Script=Hebrew}/u.test(ch)) found.add("hebrew");
    else if (/\p{Script=Arabic}/u.test(ch)) found.add("arabic");
    else if (/\p{Script=Han}/u.test(ch)) found.add("han");
    else if (/\p{Script=Hiragana}|\p{Script=Katakana}/u.test(ch)) found.add("kana");
    else if (/\p{Script=Hangul}/u.test(ch)) found.add("hangul");
    else if (/\p{L}/u.test(ch)) found.add("other");
  }
  return found;
}

/** Damerau-Levenshtein distance (adjacent swaps count once), for near-miss domain names. */
export function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  const rows = a.length + 1;
  const cols = b.length + 1;
  const d: number[][] = Array.from({ length: rows }, (_, i) => Array.from({ length: cols }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i < rows; i++) {
    for (let j = 1; j < cols; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}
