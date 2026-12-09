// The column sizes writes must respect. SQL error 8152 ("string would be truncated") rolls back the whole
// transaction and shows staff raw SQL text; checking first names the field instead (P6-2, P6-3).
// Sizes are the real columns in migrations/ (030 keys, 037 tenancy register, 053 carparks, 096+ additions).

export type FieldCheck = readonly [label: string, value: unknown, max: number];

export interface TooLong {
  code: "FIELD_TOO_LONG";
  error: string;
  field: string;
  max: number;
}

/** The first text field over its column size, or null. Non-strings are not this check's business. */
export function firstTooLong(fields: ReadonlyArray<FieldCheck>): TooLong | null {
  for (const [label, value, max] of fields) {
    if (typeof value === "string" && value.length > max) {
      return {
        code: "FIELD_TOO_LONG",
        error: `${label} is too long: ${value.length} characters, at most ${max}.`,
        field: label,
        max,
      };
    }
  }
  return null;
}

export const KEY_LIMITS = {
  CheckInPhotoBlobUrl: 500,
  CheckOutPhotoBlobUrl: 500,
  CheckedOutTo: 200,
  Description: 200,
  KeyNumber: 50,
  Level: 50,
  Notes: 500,
  PhotoBlobUrl: 500,
  StorageLocation: 200,
  SubType: 50,
} as const;

/** dbo.Tenants text columns (migrations 037, 038, 039, 040, 097, 099, 159, 160). */
export const TENANT_LIMITS = {
  Abn: 20, Acn: 20, AccountsEmail: 255, AccountsPhone: 50, BusinessTenanciesAct: 100, CpiRegion: 20,
  GstBasis: 3, IdNo: 50, InformationSheetAsAt: 50, InformationSheetReference: 500, LeaseType: 30,
  LegalName: 255, Lot: 100, MyobId: 100, OptionPeriods: 500, PostalAddress: 500,
  PrimaryContactEmail: 255, PrimaryContactName: 200, PrimaryContactPhone: 50, RenewalLetterIssueBy: 255,
  ReviewType: 100, SecurityDepositMethod: 100, SecurityDepositRequired: 500, Status: 20,
  StreetAddress: 500, TradingName: 255,
} as const;

export const OCCUPANCY_LIMITS = { Area: 100, Level: 100, Notes: 500 } as const;
export const CARPARK_LIMITS = { CarparkId: 50, Identifier: 60, Type: 40 } as const;

export const fieldChecks = (body: Record<string, unknown> | null | undefined, limits: Record<string, number>): FieldCheck[] =>
  Object.entries(limits).map(([name, max]) => [name, body?.[name], max] as const);
