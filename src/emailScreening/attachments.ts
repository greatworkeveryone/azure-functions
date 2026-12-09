// Attachment names, judged by their ending alone. The files themselves are never opened here, and
// never fetched: a name is a string.

import { hasBidi, hasInvisible, stripInvisible } from "./text";

export type AttachmentVerdict = "risky" | "macro" | "archive" | "web_page" | "double_extension" | "hidden_characters";

const EXECUTABLE = new Set([
  "exe", "scr", "com", "pif", "bat", "cmd", "ps1", "psm1", "vbs", "vbe", "js", "jse", "wsf", "wsh", "hta", "msi", "msp", "mst", "jar",
  "lnk", "reg", "cpl", "dll", "sys", "apk", "app", "dmg", "pkg", "sh", "command", "ws", "inf", "gadget", "appx", "msix", "chm", "url",
]);
const MACRO = new Set(["docm", "dotm", "xlsm", "xltm", "xlam", "pptm", "potm", "ppam", "sldm", "xlsb"]);
const ARCHIVE = new Set(["zip", "rar", "7z", "gz", "tgz", "tar", "bz2", "xz", "iso", "img", "vhd", "vhdx", "cab", "ace", "arj", "z"]);
const WEB = new Set(["html", "htm", "xhtml", "shtml", "mht", "mhtml", "svg", "xml", "one", "onetoc2"]);
const DOCUMENT_LIKE = new Set(["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "rtf", "jpg", "jpeg", "png", "gif", "csv", "mp3", "mp4", "heic"]);

export interface AttachmentFinding {
  extension: string;
  verdict: AttachmentVerdict;
}

/** The last extension of a name, lower case, without the dot; "" when there is none. */
export function extensionOf(name: string): string {
  const base = stripInvisible(name).trim().split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 && dot < base.length - 1 ? base.slice(dot + 1).toLowerCase().replace(/[\s.]+$/, "") : "";
}

export function judgeAttachment(name: string): AttachmentFinding | null {
  const ext = extensionOf(name);
  if (hasBidi(name) || hasInvisible(name)) return { extension: ext, verdict: "hidden_characters" };
  const base = stripInvisible(name).trim().split(/[\\/]/).pop() ?? "";
  const parts = base.toLowerCase().split(".");
  const earlier = parts.length > 2 ? parts[parts.length - 2] : "";
  if (EXECUTABLE.has(ext)) return { extension: ext, verdict: DOCUMENT_LIKE.has(earlier) ? "double_extension" : "risky" };
  if ((ARCHIVE.has(ext) || WEB.has(ext)) && DOCUMENT_LIKE.has(earlier)) return { extension: ext, verdict: "double_extension" };
  if (MACRO.has(ext)) return { extension: ext, verdict: "macro" };
  if (ARCHIVE.has(ext)) return { extension: ext, verdict: "archive" };
  if (WEB.has(ext)) return { extension: ext, verdict: "web_page" };
  return null;
}
