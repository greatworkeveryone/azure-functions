// Reads the uploaded key spreadsheet into raw rows. Shared by previewKeyImport and bulkImportKeys,
// so both see the same rows, the same limits and the same refusals. Reads only; writes nothing.

import { createHash } from "node:crypto";
import type { HttpRequest, HttpResponseInit } from "@azure/functions";
import type ExcelJS from "exceljs";
import { loadExcelJS } from "../xlsx-load";
import { assertSafeXlsx, XlsxRejectedError } from "../xlsx-safe";
import { cellValueText } from "../xlsx-cells";
import { MAX_IMPORT_BYTES, MAX_IMPORT_ROWS } from "./rules";
import type { RawKeyRow } from "./analyse";

export interface KeyImportFile {
  fileName: string;
  sha256: string;
  rows: RawKeyRow[];
  /** Rows that were entirely blank. */
  blankSkipped: number;
  /** Row numbers the person ticked "Add anyway" for (bulkImportKeys only). */
  includeRows: Set<number>;
}

export async function readKeyImportFile(request: HttpRequest): Promise<{ ok: true; file: KeyImportFile } | { ok: false; response: HttpResponseInit }> {
  const fail = (status: number, error: string) => ({ ok: false as const, response: { status, jsonBody: { error } } });
  const formData = await request.formData();
  const upload = formData.get("file") as File | null;
  if (!upload) return fail(400, "'file' field required");
  if (upload.size > MAX_IMPORT_BYTES) {
    return fail(413, `That file is ${(upload.size / 1024 / 1024).toFixed(0)} MB. Keys sheets are normally under 1 MB; the limit is 10 MB. Save it as .xlsx and remove blank rows.`);
  }

  const buffer = Buffer.from(await upload.arrayBuffer());
  // Refuse zip bombs before ExcelJS unpacks the file into memory (sprint F, code review 2).
  try {
    assertSafeXlsx(buffer);
  } catch (error) {
    if (error instanceof XlsxRejectedError) return fail(400, error.message);
    throw error;
  }
  const { Workbook } = await loadExcelJS();
  const wb = new Workbook();
  await wb.xlsx.load(buffer as unknown as ExcelJS.Buffer);
  // Use "Keys" sheet by name: the template has hidden reference sheets, so the index is not reliable.
  const ws = wb.getWorksheet("Keys") ?? wb.worksheets.find((s) => !s.name.startsWith("_")) ?? wb.worksheets[0];
  if (!ws) return fail(400, "No readable sheet found in uploaded file");

  const headerMap = new Map<string, number>();
  ws.getRow(1).eachCell((cell, colNum) => {
    const h = cellValueText(cell.value);
    if (h) headerMap.set(h, colNum);
  });

  // Rows entirely blank are skipped (and counted); anything with a value is validated, so a
  // row missing both Item Type and Building is reported rather than vanishing.
  const rows: RawKeyRow[] = [];
  let blankSkipped = 0;
  ws.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return;
    const cells: Record<string, string> = {};
    headerMap.forEach((colNum, header) => {
      const cell = row.getCell(colNum);
      cells[header] = cellValueText(cell.value, cell.numFmt);
    });
    if (Object.values(cells).every((v) => v === "")) blankSkipped++;
    else rows.push({ rowNum: rowNumber, cells });
  });
  if (rows.length > MAX_IMPORT_ROWS) return fail(400, `Import at most ${MAX_IMPORT_ROWS} rows at a time`);

  return {
    ok: true,
    file: {
      fileName: String((upload as { name?: unknown }).name ?? "keys.xlsx").slice(0, 260),
      sha256: createHash("sha256").update(buffer).digest("hex"),
      rows,
      blankSkipped,
      includeRows: parseIncludeRows(formData.get("includeRows")),
    },
  };
}

/** `includeRows` is a JSON array of row numbers, or a comma-separated list. Anything else is ignored. */
export function parseIncludeRows(value: unknown): Set<number> {
  if (typeof value !== "string" || value.trim() === "") return new Set();
  let list: unknown;
  try {
    list = JSON.parse(value);
  } catch {
    list = value.split(",").map((s) => Number(s.trim()));
  }
  if (!Array.isArray(list)) return new Set();
  return new Set(list.filter((n): n is number => typeof n === "number" && Number.isInteger(n) && n > 1));
}
