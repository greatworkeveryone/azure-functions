import { sqlDateToIso } from "./nextReviewDate";
import { isoTimestamp } from "./tenancyScheduleWrite";

// Agreed services (UX2): what Randazzo Properties has agreed to provide a tenant under a tenancy.
// Pure rules and row mapping; the routes are in functions/agreedServices.ts. The frontend keeps the
// same kind and payer lists in src/constants/agreedServices.ts.

export const SERVICE_KINDS = [
  "cleaning",
  "air_conditioning",
  "security",
  "waste",
  "grounds",
  "lift",
  "fire_services",
  "pest_control",
  "car_parking",
  "after_hours_access",
  "utilities",
  "signage",
  "other",
] as const;
export type ServiceKind = (typeof SERVICE_KINDS)[number];

export const PAID_BY = ["rent", "outgoings", "separate"] as const;
export type PaidBy = (typeof PAID_BY)[number];

export interface AgreedServiceFields {
  clauseRef: string | null;
  contractorId: number | null;
  description: string;
  frequency: string | null;
  fromDate: string | null;
  notes: string | null;
  paidBy: PaidBy;
  serviceKind: ServiceKind;
  toDate: string | null;
}

const LIMITS = { clauseRef: 300, description: 1000, frequency: 200, notes: 2000 } as const;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function optionalText(value: unknown, field: keyof typeof LIMITS): string | null | { error: string } {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") return { error: `${field} must be text` };
  const text = value.trim();
  if (text.length > LIMITS[field]) return { error: `${field} must be ${LIMITS[field]} characters or fewer` };
  return text === "" ? null : text;
}

function optionalDate(value: unknown, field: string): string | null | { error: string } {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !ISO_DATE.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
    return { error: `${field} must be a date (YYYY-MM-DD)` };
  }
  return value;
}

/** The writable fields of a create or an edit, validated, or the first thing wrong. */
export function parseAgreedServiceFields(body: Record<string, unknown> | null): { fields: AgreedServiceFields } | { error: string } {
  if (!body) return { error: "A body is required" };
  const kind = body.ServiceKind;
  if (typeof kind !== "string" || !(SERVICE_KINDS as readonly string[]).includes(kind)) return { error: "ServiceKind is not a known kind of service" };
  const paidBy = body.PaidBy;
  if (typeof paidBy !== "string" || !(PAID_BY as readonly string[]).includes(paidBy)) return { error: "PaidBy must be rent, outgoings or separate" };
  const description = typeof body.Description === "string" ? body.Description.trim() : "";
  if (!description) return { error: "Description is required: say what was agreed" };
  if (description.length > LIMITS.description) return { error: `Description must be ${LIMITS.description} characters or fewer` };

  const frequency = optionalText(body.Frequency, "frequency");
  const clauseRef = optionalText(body.ClauseRef, "clauseRef");
  const notes = optionalText(body.Notes, "notes");
  const fromDate = optionalDate(body.FromDate, "FromDate");
  const toDate = optionalDate(body.ToDate, "ToDate");
  for (const part of [frequency, clauseRef, notes, fromDate, toDate]) {
    if (part !== null && typeof part === "object") return part;
  }
  if (typeof fromDate === "string" && typeof toDate === "string" && toDate < fromDate) return { error: "ToDate cannot be before FromDate" };

  const contractor = body.ContractorId;
  if (contractor !== undefined && contractor !== null && (typeof contractor !== "number" || !Number.isInteger(contractor) || contractor <= 0)) {
    return { error: "ContractorId must be a contractor id" };
  }
  return {
    fields: {
      clauseRef: clauseRef as string | null,
      contractorId: (contractor as number | null | undefined) ?? null,
      description,
      frequency: frequency as string | null,
      fromDate: fromDate as string | null,
      notes: notes as string | null,
      paidBy: paidBy as PaidBy,
      serviceKind: kind as ServiceKind,
      toDate: toDate as string | null,
    },
  };
}

/** The column list every read selects, aliased to the camelCase wire shape by agreedServiceToApi. */
export const AGREED_SERVICE_COLUMNS = `s.AgreedServiceId, s.TenantId, s.BuildingId, s.ServiceKind, s.Description, s.Frequency, s.PaidBy,
  s.ContractorId, c.ContractorName, s.FromDate, s.ToDate, s.ClauseRef, s.Notes, s.Version,
  s.CreatedAt, s.CreatedByName, s.UpdatedAt, s.UpdatedByName, s.ArchivedAt, s.ArchivedBy, s.ArchiveReason`;

export interface AgreedServiceApi extends AgreedServiceFields {
  agreedServiceId: string;
  archiveReason: string | null;
  archivedAt: string | null;
  archivedBy: string | null;
  buildingId: number;
  contractorName: string | null;
  createdAt: string | null;
  createdByName: string;
  tenantId: number;
  updatedAt: string | null;
  updatedByName: string;
  version: number;
}

export function agreedServiceToApi(row: Record<string, unknown>): AgreedServiceApi {
  return {
    agreedServiceId: String(row.AgreedServiceId),
    archiveReason: (row.ArchiveReason as string | null) ?? null,
    archivedAt: isoTimestamp(row.ArchivedAt),
    archivedBy: (row.ArchivedBy as string | null) ?? null,
    buildingId: row.BuildingId as number,
    clauseRef: (row.ClauseRef as string | null) ?? null,
    contractorId: (row.ContractorId as number | null) ?? null,
    contractorName: (row.ContractorName as string | null) ?? null,
    createdAt: isoTimestamp(row.CreatedAt),
    createdByName: String(row.CreatedByName ?? ""),
    description: String(row.Description ?? ""),
    frequency: (row.Frequency as string | null) ?? null,
    fromDate: sqlDateToIso(row.FromDate),
    notes: (row.Notes as string | null) ?? null,
    paidBy: row.PaidBy as PaidBy,
    serviceKind: row.ServiceKind as ServiceKind,
    tenantId: row.TenantId as number,
    toDate: sqlDateToIso(row.ToDate),
    updatedAt: isoTimestamp(row.UpdatedAt),
    updatedByName: String(row.UpdatedByName ?? ""),
    version: row.Version as number,
  };
}

/** The fields a ledger entry records for a service: what was agreed, without people's names. */
export function ledgerSnapshot(service: Pick<AgreedServiceApi, keyof AgreedServiceFields>): Record<string, unknown> {
  return { ...service };
}
