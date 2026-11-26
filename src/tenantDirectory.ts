import { sqlDateToIso } from "./nextReviewDate";

// The tenant register's rows (UX2): one per tenancy, lean enough to list the whole portfolio. dbo.Tenants has one
// row per tenancy, not per party; the client groups rows that name the same party (same ABN, ACN or MYOB id).

export const DIRECTORY_COLUMNS = `t.TenantId, t.BuildingId, t.LegalName, t.TradingName, t.Status, t.Commencement, t.Expiry, t.NextReviewDate,
  t.Abn, t.Acn, t.MyobId, t.RentPerAnnum, t.PrimaryContactName, t.PrimaryContactEmail, t.PrimaryContactPhone,
  t.AccountsPhone, t.AccountsEmail, t.IsTest,
  (SELECT COUNT(*) FROM dbo.Jobs j WHERE j.TenantID = t.TenantId AND j.IsArchived = 0 AND j.Status <> 'Done'
     AND (j.IsTest = 0 OR @ShowTest = 1)) AS OpenJobs`;

export interface TenantDirectoryRow {
  abn: string | null;
  accountsEmail: string | null;
  accountsPhone: string | null;
  acn: string | null;
  buildingId: number;
  commencement: string | null;
  contactEmail: string | null;
  contactName: string | null;
  contactPhone: string | null;
  expiry: string | null;
  isTest: boolean;
  legalName: string;
  myobId: string | null;
  nextReviewDate: string | null;
  openJobs: number;
  /** Levels and areas this tenancy occupies, "Level 3 / Suite 4". */
  premises: string[];
  /** Null when the caller may not see rent. */
  rentPerAnnum: number | null;
  status: string;
  tenantId: number;
  tradingName: string | null;
}

const text = (value: unknown): string | null => (typeof value === "string" && value.trim() !== "" ? value : null);

export function directoryRowToApi(row: Record<string, unknown>, premises: string[], seesMoney: boolean): TenantDirectoryRow {
  const rent = row.RentPerAnnum === null || row.RentPerAnnum === undefined ? null : Number(row.RentPerAnnum);
  return {
    abn: text(row.Abn),
    accountsEmail: text(row.AccountsEmail),
    accountsPhone: text(row.AccountsPhone),
    acn: text(row.Acn),
    buildingId: row.BuildingId as number,
    commencement: sqlDateToIso(row.Commencement),
    contactEmail: text(row.PrimaryContactEmail),
    contactName: text(row.PrimaryContactName),
    contactPhone: text(row.PrimaryContactPhone),
    expiry: sqlDateToIso(row.Expiry),
    isTest: row.IsTest === true,
    legalName: String(row.LegalName ?? ""),
    myobId: text(row.MyobId),
    // Review dates belong to the money side of a lease: left out for roles without it.
    nextReviewDate: seesMoney ? sqlDateToIso(row.NextReviewDate) : null,
    openJobs: Number(row.OpenJobs) || 0,
    premises,
    rentPerAnnum: seesMoney ? rent : null,
    status: String(row.Status ?? ""),
    tenantId: row.TenantId as number,
    tradingName: text(row.TradingName),
  };
}
