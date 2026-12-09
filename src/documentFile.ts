import type { HttpResponseInit } from "@azure/functions";

export const DOCUMENT_FILE_TYPES = ["application/pdf", "image/jpeg", "image/png", "image/webp"] as const;
export const DOCUMENT_MAX_BYTES = 10 * 1024 * 1024;

/** Type and size of an uploaded register file; null when it is acceptable. */
export function documentFileRefusal(file: { type: string; size: number }): HttpResponseInit | null {
  if (!(DOCUMENT_FILE_TYPES as readonly string[]).includes(file.type))
    return { status: 415, jsonBody: { error: "Use PDF, JPEG, PNG or WebP" } };
  if (file.size < 1 || file.size > DOCUMENT_MAX_BYTES)
    return { status: 413, jsonBody: { error: "Use a file up to 10 MB" } };
  return null;
}

/** The first bytes must be what the declared type says, whatever the file is called. */
export function documentBytesMatchType(bytes: Buffer, type: string): boolean {
  if (type === "application/pdf") return bytes.subarray(0, 5).toString() === "%PDF-";
  if (type === "image/jpeg") return bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  if (type === "image/png") return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  return bytes.subarray(0, 4).toString() === "RIFF" && bytes.subarray(8, 12).toString() === "WEBP";
}

/** A name that is safe to store and to put in a header. */
export function documentFileName(name: string): string {
  return name.replace(/[\x00-\x1f\x7f/\\]/g, "_").slice(0, 200) || "document";
}
