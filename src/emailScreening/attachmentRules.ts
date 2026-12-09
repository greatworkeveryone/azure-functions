// Turns attachment names into findings' raw material (see attachments.ts for the extension lists).

import { judgeAttachment, type AttachmentVerdict } from "./attachments";
import { printable } from "./text";

export interface NamedAttachmentFinding {
  extension: string;
  name: string;
  verdict: AttachmentVerdict;
}

export function readAttachmentFindings(names: readonly string[]): NamedAttachmentFinding[] {
  const out: NamedAttachmentFinding[] = [];
  for (const name of names.slice(0, 50)) {
    const verdict = judgeAttachment(name);
    if (verdict) out.push({ extension: verdict.extension, name: printable(name, 80), verdict: verdict.verdict });
  }
  return out;
}
