// A purchase order's PDF and default email are built at preview time from its cost, payee, scope and
// justification. When an edit changes any of those, the stored PDF and the stored default email text
// describe the old order and must not be sent (P3-01). The PDF reference is cleared, so send refuses
// until the order is previewed again; the email text is cleared too unless the edit supplies its own.

export interface PoPreviewBefore {
  contractorId?: number | null;
  contractorName?: string | null;
  costJustification?: string | null;
  costNotToExceed?: number | string | null;
  emailBody?: string | null;
  emailSubject?: string | null;
  estimatedCost?: number | string | null;
  pdfBlobName?: string | null;
  scope?: string | null;
}

export interface PoPreviewChange {
  contractorId?: number | null;
  contractorName?: string | null;
  costJustification?: string | null;
  costNotToExceed?: number | null;
  emailBody?: string | null;
  emailSubject?: string | null;
  estimatedCost?: number | null;
  scope?: string | null;
}

const text = (v: string | null | undefined): string | null => (v == null || v.trim() === "" ? null : v.trim());
const num = (v: number | string | null | undefined): number | null => (v == null || v === "" ? null : Number(v));

export function poPreviewStaleEffects(before: PoPreviewBefore, change: PoPreviewChange): { clearEmail: boolean; clearPdf: boolean } {
  const moneyOrPayee =
    (change.estimatedCost !== undefined && num(change.estimatedCost) !== num(before.estimatedCost)) ||
    (change.costNotToExceed !== undefined && num(change.costNotToExceed) !== num(before.costNotToExceed)) ||
    (change.contractorId !== undefined && (change.contractorId ?? null) !== (before.contractorId ?? null)) ||
    (change.contractorName !== undefined && text(change.contractorName) !== text(before.contractorName));
  const words =
    (change.scope !== undefined && text(change.scope) !== text(before.scope)) ||
    (change.costJustification !== undefined && text(change.costJustification) !== text(before.costJustification));
  if (!moneyOrPayee && !words) return { clearEmail: false, clearPdf: false };
  const suppliesEmail = change.emailBody !== undefined || change.emailSubject !== undefined;
  return {
    clearEmail: !suppliesEmail && (text(before.emailBody) !== null || text(before.emailSubject) !== null),
    clearPdf: text(before.pdfBlobName) !== null,
  };
}
