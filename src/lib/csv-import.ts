import { TransactionType, parseTransactionType, parseIncomeType } from "./types";
import {
  Transaction,
  ColumnMapping,
  createTransaction,
  isDualColumn,
} from "./models";

export interface CSVImportResult {
  transactions: Transaction[];
  skippedRows: { row: number; reason: string }[];
  detectedMapping: ColumnMapping;
  headers: string[];
}

/** Detected encoding label, exported for telemetry/UI surfacing. */
export type CSVEncoding = "utf-8" | "utf-8-bom" | "utf-16-le" | "utf-16-be";

/** Decode a CSV file's bytes into a string with the correct text encoding.
 *
 *  FileReader.readAsText() defaults to UTF-8. Files saved by Excel on Windows
 *  (Save As → CSV) are commonly UTF-16 LE with a BOM, and reading those as
 *  UTF-8 turns every other byte into the Unicode replacement character (⊠).
 *  Customer-reported as "CSV won't import" — see BUG-FIX-PLAN.md B10.
 *
 *  Detection order:
 *    1. UTF-16 LE BOM (0xFF 0xFE)        — Windows-Excel default
 *    2. UTF-16 BE BOM (0xFE 0xFF)        — older Mac and Java exports
 *    3. UTF-8 BOM    (0xEF 0xBB 0xBF)   — strip BOM, decode as UTF-8
 *    4. No-BOM heuristic: if >30% of the first 1KB are NUL bytes, treat as
 *       UTF-16 LE (the most common no-BOM variant from Windows tooling).
 *    5. Fall through to UTF-8 (the modern default).
 *
 *  Always returns a string with no BOM at position 0 (TextDecoder strips it
 *  automatically when the encoding is recognized). */
export function decodeCSVBuffer(buffer: ArrayBuffer): { text: string; encoding: CSVEncoding } {
  const bytes = new Uint8Array(buffer);

  // 1. UTF-16 LE BOM
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { text: new TextDecoder("utf-16le").decode(buffer), encoding: "utf-16-le" };
  }
  // 2. UTF-16 BE BOM
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return { text: new TextDecoder("utf-16be").decode(buffer), encoding: "utf-16-be" };
  }
  // 3. UTF-8 BOM
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xef &&
    bytes[1] === 0xbb &&
    bytes[2] === 0xbf
  ) {
    // TextDecoder with default ignoreBOM=false strips the BOM for us.
    return { text: new TextDecoder("utf-8").decode(buffer), encoding: "utf-8-bom" };
  }

  // 4. No-BOM heuristic for UTF-16. Sample the first 1KB and count NUL bytes.
  //    Real ASCII CSV has essentially zero NUL bytes; UTF-16 LE puts a NUL
  //    after every ASCII char (and vice versa for UTF-16 BE).
  const sampleLen = Math.min(bytes.length, 1024);
  if (sampleLen >= 8) {
    let evenNulls = 0; // bytes at odd indices = 0 → likely UTF-16 LE
    let oddNulls = 0;  // bytes at even indices = 0 → likely UTF-16 BE
    for (let i = 0; i < sampleLen; i++) {
      if (bytes[i] === 0x00) {
        if (i % 2 === 1) evenNulls++;
        else oddNulls++;
      }
    }
    const pairs = Math.floor(sampleLen / 2);
    if (evenNulls / pairs > 0.3) {
      return { text: new TextDecoder("utf-16le").decode(buffer), encoding: "utf-16-le" };
    }
    if (oddNulls / pairs > 0.3) {
      return { text: new TextDecoder("utf-16be").decode(buffer), encoding: "utf-16-be" };
    }
  }

  // 5. Fall through to UTF-8.
  return { text: new TextDecoder("utf-8").decode(buffer), encoding: "utf-8" };
}

/** A file that isn't CSV text, such as a PDF statement. Its message is written for the user. */
export class UnsupportedFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedFileError";
  }
}

const EXPORT_CSV_HINT =
  'Sovereign Tax imports CSV files. On your exchange\'s website, look under Transactions, History or Tax Documents for "Export CSV" or "Download transaction history", then import that file.';

/**
 * Recognize files that aren't CSV text from their first bytes and say what they are.
 * Returns null for anything that could be text.
 *
 * A customer dropped a monthly PDF statement on Import: its first line "%PDF-1.7" became
 * the only column and lines like "1 0 obj" became rows. Drag-and-drop accepts any file
 * (only Browse filters to .csv/.txt), so the content is checked, not just the name.
 * NUL bytes alone prove nothing — UTF-16 CSVs from Excel are full of them — hence
 * signatures here and looksLikeBinary() on the decoded text.
 */
export function describeUnsupportedFile(fileName: string, buffer: ArrayBuffer): string | null {
  const bytes = new Uint8Array(buffer, 0, Math.min(buffer.byteLength, 8));
  const startsWith = (...signature: number[]) => signature.every((b, i) => bytes[i] === b);
  const name = fileName ? `"${fileName}"` : "This file";
  const extension = fileName.includes(".") ? fileName.slice(fileName.lastIndexOf(".") + 1).toLowerCase() : "";
  const isZip = startsWith(0x50, 0x4b, 0x03, 0x04); // "PK": .xlsx, .numbers, .ods and .zip are all zip archives

  if (startsWith(0x25, 0x50, 0x44, 0x46, 0x2d)) {
    // "%PDF-"
    return `${name} is a PDF (such as a monthly account statement), not a CSV. ${EXPORT_CSV_HINT}`;
  }
  if (startsWith(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1) || (isZip && ["xlsx", "xlsm", "xls", "ods", "numbers"].includes(extension))) {
    // Legacy Excel (.xls) is an OLE2 compound file; the newer formats are zip archives
    return `${name} is a spreadsheet file, not a CSV. Open it in Excel, Numbers or Google Sheets and save or export it as CSV (File → Save As or Export → CSV), then import the CSV.`;
  }
  if (isZip) {
    return `${name} is a compressed file (such as a .zip), not a CSV. If it contains your transaction history, extract the CSV from it and import that.`;
  }
  if (startsWith(0x89, 0x50, 0x4e, 0x47) || startsWith(0xff, 0xd8, 0xff) || startsWith(0x47, 0x49, 0x46, 0x38)) {
    // PNG, JPEG, GIF — e.g. a screenshot of the transaction list
    return `${name} is an image, not a CSV. ${EXPORT_CSV_HINT}`;
  }
  return null;
}

/** True when decoded "text" is really binary: replacement or control characters, which
 *  CSV text doesn't contain, make up more than a tenth of its start. */
export function looksLikeBinary(text: string): boolean {
  const sample = text.slice(0, 4096);
  if (sample.length === 0) return false;
  let unreadable = 0;
  for (let i = 0; i < sample.length; i++) {
    const c = sample.charCodeAt(i);
    if (c === 0xfffd || c === 0x7f || (c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d)) unreadable++;
  }
  return unreadable / sample.length > 0.1;
}

/** Decode a file chosen for import, or throw UnsupportedFileError when it isn't CSV text. */
export function decodeImportFile(fileName: string, buffer: ArrayBuffer): string {
  const problem = describeUnsupportedFile(fileName, buffer);
  if (problem) throw new UnsupportedFileError(problem);
  const { text } = decodeCSVBuffer(buffer);
  if (looksLikeBinary(text)) {
    throw new UnsupportedFileError(`${fileName ? `"${fileName}"` : "This file"} doesn't contain readable text, so it isn't a CSV. ${EXPORT_CSV_HINT}`);
  }
  return text;
}

// Column name variations for auto-detection
const columnVariations: Record<string, string[]> = {
  date: [
    "date", "timestamp", "time", "datetime", "transaction date", "trade date",
    "created at", "created_at", "confirmed at", "date and time", "date/time",
    "order date", "execution date", "settlement date",
  ],
  type: [
    "type", "transaction type", "side", "trade type", "action", "transaction_type",
    "tag", "tx_type", "trade_type", "order type", "ordertype", "offer type",
    "disposition type", "category", "event",
  ],
  amount: [
    "amount", "quantity", "size", "btc amount", "bitcoin", "btc", "volume",
    "asset amount", "net amount", "quantity transacted",
    "amount (btc)", "amount btc", "quantity (btc)",
    "amount in btc", "btc quantity", "vol", "crypto amount", "coin amount",
    "asset quantity", "bitcoin amount", "unit count",
  ],
  price: [
    "price", "price per btc", "rate", "unit price", "btc price", "price usd",
    "spot price", "asset price", "price at transaction",
    "spot price at transaction", "usd spot price at transaction",
    "price (usd)", "price (btc)", "unit price (usd)",
    "fill price", "executed price", "execution price", "market price",
    "price per coin", "spot price currency",
  ],
  total: [
    "total", "total usd", "usd total", "value", "total value", "subtotal",
    "total (inclusive of fees and/or spread)", "usd amount",
    "usd total (inclusive of fees)", "usd subtotal",
    "total (usd)", "proceeds", "net proceeds", "cost", "cost basis",
    "usd value", "notional", "notional value", "executed value",
    "amount usd", "amount (usd)", "total cost",
  ],
  fee: [
    "fee", "fees", "commission", "spread", "trading fee", "transaction fee",
    "fee amount", "fee (usd)", "fee usd", "total fee",
    "fees and/or spread", "trading fee (usd)", "network fee", "mining fee",
    "gas fee", "fee (btc)",
  ],
  wallet: ["wallet", "wallet name", "sub-account", "sub account"],
  exchange: ["exchange", "source", "platform", "venue", "account", "portfolio"],
  notes: [
    "notes", "description", "memo", "comment", "specification",
    "order id", "trade id", "transaction id", "tx id",
  ],
  asset: [
    "asset", "asset type", "symbol", "size unit", "product",
    "cryptocurrency", "coin type", "coin", "currency", "crypto",
    "digital asset", "asset name",
  ],
  receivedQuantity: ["received quantity", "received amount"],
  receivedCurrency: ["received currency"],
  sentQuantity: ["sent quantity", "sent amount"],
  sentCurrency: ["sent currency"],
};

/** Total-column headers that ALREADY include fees in the amount.
 *  Coinbase's "Total (inclusive of fees and/or spread)" is the common one: for a buy
 *  it is what you PAID (fee included), and for a sell it is what you RECEIVED (fee
 *  already deducted). Applying the fee again to these corrupts the numbers in both
 *  directions — cost basis is overstated on buys, proceeds understated on sells. */
const FEE_INCLUSIVE_TOTAL_HEADERS = [
  "total (inclusive of fees and/or spread)",
  "usd total (inclusive of fees)",
];

/** Does this header name indicate a fee-inclusive total? */
export function headerIncludesFee(header: string | undefined): boolean {
  if (!header) return false;
  const h = header.toLowerCase().trim();
  if (FEE_INCLUSIVE_TOTAL_HEADERS.includes(h)) return true;
  // Generic catch for wordings not in the list: "incl fees", "including fees",
  // "inclusive of fees", "net of fees" (sell-side phrasing for an already-netted total).
  return /\b(incl\.?|including|inclusive|net)\b[^a-z]{0,8}(of\s+)?fee/.test(h);
}

/** Resolve whether the mapped total already includes fees.
 *  An explicit user choice (set in the import mapping editor) always wins; otherwise
 *  fall back to header detection so mappings saved by older versions still behave. */
export function resolveTotalIncludesFee(mapping: ColumnMapping): boolean {
  if (mapping.totalIncludesFee !== undefined) return mapping.totalIncludesFee;
  return headerIncludesFee(mapping.total);
}

// Keyword rules for fallback detection (Pass 5).
// Each rule: field name → array of keyword patterns.
// A pattern is { must: words the header must contain ALL of, not?: words it must NOT contain }.
// Only used for fields still unmapped after exact-match passes.
const keywordFallbacks: Record<string, { must: string[]; not?: string[] }[]> = {
  date: [
    { must: ["date"] },
    { must: ["timestamp"] },
  ],
  type: [
    { must: ["type"], not: ["asset", "coin", "currency", "fee"] },
    { must: ["side"] },
  ],
  amount: [
    { must: ["amount", "btc"] },
    { must: ["amount", "bitcoin"] },
    { must: ["amount", "crypto"] },
    { must: ["quantity", "btc"] },
    { must: ["quantity", "bitcoin"] },
    { must: ["quantity", "crypto"] },
    { must: ["btc", "amount"] },
    { must: ["vol"] },
  ],
  price: [
    { must: ["price"], not: ["total"] },
    { must: ["rate"], not: ["fee"] },
  ],
  total: [
    { must: ["total"], not: ["fee"] },
    { must: ["proceeds"] },
    { must: ["amount", "usd"] },
    { must: ["value", "usd"] },
    { must: ["cost"], not: ["fee"] },
  ],
  fee: [
    { must: ["fee"] },
    { must: ["commission"] },
  ],
  notes: [
    { must: ["note"] },
    { must: ["description"] },
    { must: ["memo"] },
  ],
};

// Date formats
const dateFormats = [
  "yyyy-MM-dd",
  "MM/dd/yyyy",
  "dd/MM/yyyy",
  "yyyy-MM-dd HH:mm:ss",
  "MM/dd/yyyy HH:mm:ss",
  "yyyy-MM-ddTHH:mm:ss",
  "yyyy-MM-ddTHH:mm:ssZ",
  "yyyy-MM-ddTHH:mm:ss.SSS",
  "yyyy-MM-ddTHH:mm:ss.SSSZ",
  "yyyy-MM-dd HH:mm:ss zzz",
];

/** Parse a CSV line handling quoted fields (RFC 4180: escaped quotes via "") */
export function parseCSVLine(line: string): string[] {
  const fields: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (inQuotes) {
      if (char === '"') {
        if (i + 1 < line.length && line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        current += char;
      }
    } else {
      if (char === '"') {
        inQuotes = true;
      } else if (char === ",") {
        fields.push(current.trim());
        current = "";
      } else {
        current += char;
      }
    }
  }
  fields.push(current.trim());
  return fields;
}

/** Convert an Excel serial date number to a JS Date.
 *  Excel epoch is Jan 1, 1900 (serial 1), but includes the Lotus 1-2-3
 *  leap-year bug where Feb 29, 1900 is serial 60 despite 1900 not being
 *  a leap year. We subtract 1 for serials > 59 to correct for this. */
export function excelSerialToDate(serial: number): Date {
  // Excel day 1 = Jan 1, 1900. We need day 0 = Dec 31, 1899.
  const excelEpoch = new Date(Date.UTC(1899, 11, 31)); // Dec 31, 1899
  // Lotus 1-2-3 bug: serial 60 = Feb 29, 1900 (doesn't exist).
  // For serials > 59, the real date is one day less than Excel thinks.
  const corrected = serial > 59 ? serial - 1 : serial;
  const utc = new Date(excelEpoch.getTime() + corrected * 86400000);
  // Excel serials carry no timezone: day N is a calendar date in the user's local time.
  // Rebuild from the UTC components as a LOCAL date — returning the UTC instant put
  // every serial date on the previous local day in US timezones (a Jan 1 sale landed
  // in the prior tax year).
  return new Date(
    utc.getUTCFullYear(), utc.getUTCMonth(), utc.getUTCDate(),
    utc.getUTCHours(), utc.getUTCMinutes(), utc.getUTCSeconds(), utc.getUTCMilliseconds()
  );
}

/** Parse a date string trying multiple formats */
export function parseDate(dateStr: string): Date | null {
  let trimmed = dateStr.trim();
  if (!trimmed) return null;

  // Detect Excel serial date numbers (integers like "44192" or decimals like "44192.5").
  // The fractional part is a time component (0.5 = noon). Range 1–60000 covers
  // Excel dates from Jan 1, 1900 through ~2064.
  // Must check BEFORE new Date() because new Date("44192") parses as year 44192.
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const serial = parseFloat(trimmed);
    if (serial >= 1 && serial <= 60000) {
      return excelSerialToDate(serial);
    }
  }

  // Date-only ISO (e.g. "2025-01-01"): the JS spec parses this as UTC midnight, which is
  // the previous LOCAL day in any negative-offset timezone — a Jan 1 sale would land in the
  // prior tax year (all year filters use local getFullYear). Parse as LOCAL midnight instead,
  // consistent with how slash-format dates ("01/01/2025") have always parsed.
  const dateOnlyIso = trimmed.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (dateOnlyIso) {
    const localDate = new Date(Number(dateOnlyIso[1]), Number(dateOnlyIso[2]) - 1, Number(dateOnlyIso[3]));
    if (!isNaN(localDate.getTime())) return localDate;
  }

  // Try ISO 8601 first (most common)
  const isoDate = new Date(trimmed);
  if (!isNaN(isoDate.getTime())) return isoDate;

  // Handle " UTC" suffix (Gemini)
  if (trimmed.endsWith(" UTC")) {
    const withoutUTC = trimmed.slice(0, -4);
    const utcDate = new Date(withoutUTC + "Z");
    if (!isNaN(utcDate.getTime())) return utcDate;
    // Try without Z
    const utcDate2 = new Date(withoutUTC);
    if (!isNaN(utcDate2.getTime())) return utcDate2;
  }

  // Strip timezone abbreviation (CST, EST, etc)
  const withoutTZ = trimmed.replace(/\s+[A-Z]{2,5}$/, "");
  if (withoutTZ !== trimmed) {
    const tzDate = new Date(withoutTZ);
    if (!isNaN(tzDate.getTime())) return tzDate;
  }

  // Try MM/dd/yyyy formats
  const mdyMatch = trimmed.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(.*)$/);
  if (mdyMatch) {
    const [, month, day, year, rest] = mdyMatch;
    // Always include a time component so the string never parses as date-only ISO
    // (which would be UTC midnight — see the local-midnight comment above).
    const isoStr = `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}T${rest.trim() || "00:00:00"}`;
    const mdyDate = new Date(isoStr);
    if (!isNaN(mdyDate.getTime())) return mdyDate;
  }

  return null;
}

/** Parse a decimal number from string, handling $, commas, unit suffixes, etc.
 *  Distinguishes US thousands grouping ("1,234.56") from European decimal commas
 *  ("1234,56" / "1.234,56") — stripping all commas unconditionally turned "0,5" BTC
 *  into 5 BTC (a silent 10–100× corruption). */
export function parseDecimal(str: string): number | null {
  let cleaned = str
    .trim()
    .replace(/\$/g, "")
    .replace(/\s*(BTC|XBT|USD|USDT|USDC|SAT|SATS)\s*$/i, "")
    .replace(/\s/g, "");
  if (!cleaned) return null;

  const hasComma = cleaned.includes(",");
  const hasDot = cleaned.includes(".");
  if (hasComma && hasDot) {
    // Both separators present: the rightmost one is the decimal point.
    if (cleaned.lastIndexOf(",") > cleaned.lastIndexOf(".")) {
      cleaned = cleaned.replace(/\./g, "").replace(",", "."); // European: 1.234,56
    } else {
      cleaned = cleaned.replace(/,/g, ""); // US: 1,234.56
    }
  } else if (hasComma) {
    // Comma only. Groups of exactly 3 digits after each comma = thousands grouping
    // ("1,234" / "1,000,000"). Anything else ("0,5" / "1234,56" / "0,00012345") is a
    // decimal comma. Ambiguous values like "1,234" default to thousands (US exports).
    if (/^\d{1,3}(,\d{3})+$/.test(cleaned.replace(/^[-+]/, ""))) {
      cleaned = cleaned.replace(/,/g, "");
    } else if ((cleaned.match(/,/g) || []).length === 1) {
      cleaned = cleaned.replace(",", ".");
    } else {
      return null; // multiple commas not in 3-digit groups — malformed
    }
  }

  const num = Number(cleaned);
  return isNaN(num) ? null : num;
}

/** Detect column mappings from headers */
export function detectColumns(headers: string[]): ColumnMapping {
  const headersLower = headers.map((h) => h.toLowerCase().trim());
  const mapping: ColumnMapping = {};

  // Pass 1: Match known column variations
  for (const [field, variations] of Object.entries(columnVariations)) {
    for (const variation of variations) {
      const idx = headersLower.indexOf(variation);
      if (idx !== -1) {
        const original = headers[idx];
        switch (field) {
          case "date": mapping.date = original; break;
          case "type": mapping.type = original; break;
          case "amount": mapping.amount = original; break;
          case "price": mapping.price = original; break;
          case "total": mapping.total = original; break;
          case "fee": mapping.fee = original; break;
          case "wallet": mapping.wallet = original; break;
          case "exchange": mapping.exchange = original; break;
          case "notes": mapping.notes = original; break;
          case "asset": mapping.asset = original; break;
          case "receivedQuantity": mapping.receivedQuantity = original; break;
          case "receivedCurrency": mapping.receivedCurrency = original; break;
          case "sentQuantity": mapping.sentQuantity = original; break;
          case "sentCurrency": mapping.sentCurrency = original; break;
        }
        break;
      }
    }
  }

  // Pass 2: Prefer "Asset Amount" / "Asset Price" over generic when both exist
  const headersLowerSet = new Set(headersLower);

  if (headersLowerSet.has("asset amount")) {
    const idx = headersLower.indexOf("asset amount");
    if (idx !== -1) {
      const previousAmount = mapping.amount;
      mapping.amount = headers[idx];
      if (previousAmount && previousAmount !== headers[idx] && !mapping.total) {
        mapping.total = previousAmount;
      }
    }
  }

  if (headersLowerSet.has("asset price")) {
    const idx = headersLower.indexOf("asset price");
    if (idx !== -1) {
      mapping.price = headers[idx];
    }
  }

  // Pass 3: Handle Coinbase legacy "USD " prefixed columns
  for (let i = 0; i < headers.length; i++) {
    const lower = headers[i].toLowerCase().trim();
    if (!lower.startsWith("usd ")) continue;
    const stripped = lower.slice(4);
    for (const [field, variations] of Object.entries(columnVariations)) {
      if (variations.includes(stripped)) {
        const original = headers[i];
        if (field === "price" && !mapping.price) mapping.price = original;
        if (field === "total" && !mapping.total) mapping.total = original;
        break;
      }
    }
  }

  // Pass 4: Normalize parenthetical headers — "Price (USD)" → "price usd"
  // This catches any parenthetical format not explicitly listed in variations
  for (let i = 0; i < headers.length; i++) {
    const lower = headersLower[i];
    // Skip if no parentheses
    if (!lower.includes("(")) continue;
    // Normalize: strip parens, collapse whitespace
    const normalized = lower.replace(/[()]/g, "").replace(/\s+/g, " ").trim();
    if (normalized === lower) continue;

    for (const [field, variations] of Object.entries(columnVariations)) {
      // Skip fields already mapped
      const mappedKey = field as keyof ColumnMapping;
      if (mapping[mappedKey]) continue;

      if (variations.includes(normalized)) {
        const original = headers[i];
        switch (field) {
          case "date": mapping.date = original; break;
          case "type": mapping.type = original; break;
          case "amount": mapping.amount = original; break;
          case "price": mapping.price = original; break;
          case "total": mapping.total = original; break;
          case "fee": mapping.fee = original; break;
          case "wallet": mapping.wallet = original; break;
          case "exchange": mapping.exchange = original; break;
          case "notes": mapping.notes = original; break;
          case "asset": mapping.asset = original; break;
          case "receivedQuantity": mapping.receivedQuantity = original; break;
          case "receivedCurrency": mapping.receivedCurrency = original; break;
          case "sentQuantity": mapping.sentQuantity = original; break;
          case "sentCurrency": mapping.sentCurrency = original; break;
        }
        break;
      }
    }
  }

  // Pass 5: Keyword-based fallback for fields still unmapped after exact matching.
  // Only considers headers not already claimed by another field.
  const claimedHeaders = new Set(
    Object.values(mapping).filter(Boolean).map((v) => (v as string).toLowerCase().trim())
  );

  for (const [field, patterns] of Object.entries(keywordFallbacks)) {
    const mappedKey = field as keyof ColumnMapping;
    if (mapping[mappedKey]) continue; // Already mapped by an earlier pass

    for (const pattern of patterns) {
      let matched = false;
      for (let i = 0; i < headers.length; i++) {
        const lower = headersLower[i];
        if (claimedHeaders.has(lower)) continue; // Header already used

        const hasAll = pattern.must.every((kw) => lower.includes(kw));
        const hasNone = !pattern.not || pattern.not.every((kw) => !lower.includes(kw));
        if (hasAll && hasNone) {
          switch (field) {
            case "date": mapping.date = headers[i]; break;
            case "type": mapping.type = headers[i]; break;
            case "amount": mapping.amount = headers[i]; break;
            case "price": mapping.price = headers[i]; break;
            case "total": mapping.total = headers[i]; break;
            case "fee": mapping.fee = headers[i]; break;
            case "notes": mapping.notes = headers[i]; break;
            case "exchange": mapping.exchange = headers[i]; break;
            case "wallet": mapping.wallet = headers[i]; break;
            case "asset": mapping.asset = headers[i]; break;
          }
          claimedHeaders.add(lower);
          matched = true;
          break;
        }
      }
      if (matched) break;
    }
  }

  // Flag fee-inclusive total columns so the importer does not apply the fee twice.
  // Set explicitly (true or false) whenever a total is mapped, so the mapping editor
  // has a concrete value to show and the user can override it.
  if (mapping.total) {
    mapping.totalIncludesFee = headerIncludesFee(mapping.total);
  }

  return mapping;
}

/** Find the header row index, skipping metadata/preamble rows */
function findHeaderLineIndex(lines: string[]): number {
  const allKnownColumns = new Set<string>();
  for (const variations of Object.values(columnVariations)) {
    for (const v of variations) allKnownColumns.add(v);
  }

  for (let idx = 0; idx < lines.length; idx++) {
    const fields = parseCSVLine(lines[idx]);
    if (fields.length >= 3) {
      const fieldsLower = fields.map((f) => f.toLowerCase().trim());
      const matchCount = fieldsLower.filter((f) => {
        if (allKnownColumns.has(f)) return true;
        // Also try normalizing parenthetical headers: "price (usd)" → "price usd"
        if (f.includes("(")) {
          const normalized = f.replace(/[()]/g, "").replace(/\s+/g, " ").trim();
          return allKnownColumns.has(normalized);
        }
        return false;
      }).length;
      if (matchCount >= 1) return idx;
    }
  }
  return 0;
}

/** Find the asset column for BTC-only filtering */
function findAssetColumn(headers: string[]): string | null {
  const assetVariations = ["asset", "asset type", "symbol", "size unit", "product"];
  for (const header of headers) {
    if (assetVariations.includes(header.toLowerCase().trim())) {
      return header;
    }
  }
  return null;
}

/** Find the status column for completed-only filtering */
function findStatusColumn(headers: string[]): string | null {
  return headers.find((h) => h.toLowerCase().trim() === "status") || null;
}

/** Read headers from CSV content */
/** Split CSV content into records, respecting quoted fields (RFC 4180).
 *  A newline inside a quoted field (e.g. a multi-line Coinbase note) is part of the
 *  field, NOT a record boundary — a naive split(/\r?\n/) tears such rows apart,
 *  importing a truncated fragment and skipping the rest. Embedded newlines are
 *  collapsed to spaces so downstream single-line parsing stays valid. */
export function splitCSVRecords(content: string): string[] {
  const records: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < content.length; i++) {
    const ch = content[i];
    if (ch === '"') {
      // Toggling handles escaped quotes ("") too — they toggle twice, net unchanged
      inQuotes = !inQuotes;
      current += ch;
    } else if (!inQuotes && (ch === "\n" || ch === "\r")) {
      if (ch === "\r" && content[i + 1] === "\n") i++;
      records.push(current);
      current = "";
    } else if (inQuotes && (ch === "\n" || ch === "\r")) {
      if (ch === "\r" && content[i + 1] === "\n") i++;
      current += " ";
    } else {
      current += ch;
    }
  }
  records.push(current);
  return records;
}

export function readHeaders(content: string): string[] | null {
  const cleaned = content.startsWith("\uFEFF") ? content.slice(1) : content;
  const lines = splitCSVRecords(cleaned).filter((l) => l.trim());
  if (lines.length === 0) return null;
  const headerIdx = findHeaderLineIndex(lines);
  return parseCSVLine(lines[headerIdx]);
}

/** Parse CSV content into transactions */
export function parseCSVContent(
  content: string,
  exchangeName: string,
  mapping: ColumnMapping
): CSVImportResult {
  const cleaned = content.startsWith("\uFEFF") ? content.slice(1) : content;
  // Track original 1-based line numbers BEFORE filtering blank lines, so skip-reason
  // row numbers point at the actual line in the user's file.
  const allRecords = splitCSVRecords(cleaned);
  const lines: string[] = [];
  const lineNumbers: number[] = [];
  for (let i = 0; i < allRecords.length; i++) {
    if (allRecords[i].trim()) {
      lines.push(allRecords[i]);
      lineNumbers.push(i + 1);
    }
  }

  if (lines.length <= 1) {
    return { transactions: [], skippedRows: [], detectedMapping: mapping, headers: [] };
  }

  const headerIdx = findHeaderLineIndex(lines);
  const headers = parseCSVLine(lines[headerIdx]);
  const dataLines = lines.slice(headerIdx + 1);
  const transactions: Transaction[] = [];
  const skippedRows: { row: number; reason: string }[] = [];
  const assetCol = findAssetColumn(headers);
  const statusCol = findStatusColumn(headers);

  for (let lineIdx = 0; lineIdx < dataLines.length; lineIdx++) {
    const rowNum = lineNumbers[headerIdx + 1 + lineIdx];
    const fields = parseCSVLine(dataLines[lineIdx]);

    if (fields.length < 1) {
      skippedRows.push({ row: rowNum, reason: "Empty row" });
      continue;
    }

    // Build row dict
    const row: Record<string, string> = {};
    for (let i = 0; i < headers.length; i++) {
      row[headers[i]] = i < fields.length ? fields[i] : "";
    }

    // Asset filtering
    if (assetCol && row[assetCol]) {
      const assetUpper = row[assetCol].toUpperCase().trim();
      // "BTC" must not be immediately preceded by a letter — includes("BTC") admitted
      // wrapped/derivative tokens (WBTC, TBTC, SBTC, CBBTC) into a Bitcoin-only ledger.
      // Trading-pair formats still pass: "BTC-USD", "BTCUSD" (BTC at start), "XXBTZUSD" (XBT).
      const isBTC = /(?:^|[^A-Z])BTC/.test(assetUpper) || assetUpper.includes("XBT");
      if (assetUpper && !isBTC) {
        skippedRows.push({ row: rowNum, reason: `Non-BTC asset: ${row[assetCol]}` });
        continue;
      }
    }

    // Status filtering
    if (statusCol && row[statusCol]) {
      const statusLower = row[statusCol].toLowerCase().trim();
      const completedStatuses = ["completed", "complete", "success", "successful", "settled", "filled", "done", "closed", "confirmed", "executed"];
      if (statusLower && !completedStatuses.includes(statusLower)) {
        skippedRows.push({ row: rowNum, reason: `Status: ${row[statusCol]}` });
        continue;
      }
    }

    try {
      const trans = parseTransaction(row, mapping, exchangeName);
      transactions.push(trans);
    } catch (e: any) {
      skippedRows.push({ row: rowNum, reason: e.message || "Parse error" });
    }
  }

  return { transactions, skippedRows, detectedMapping: mapping, headers };
}

function parseTransaction(
  row: Record<string, string>,
  mapping: ColumnMapping,
  exchange: string
): Transaction {
  // Date
  const dateCol = mapping.date;
  if (!dateCol || !row[dateCol]?.trim()) throw new Error("Missing date");
  const date = parseDate(row[dateCol]);
  if (!date) throw new Error(`Unable to parse date: ${row[dateCol]}`);

  if (isDualColumn(mapping)) {
    return parseDualColumnTransaction(row, mapping, date, exchange);
  }
  return parseStandardTransaction(row, mapping, date, exchange);
}

function parseDualColumnTransaction(
  row: Record<string, string>,
  mapping: ColumnMapping,
  date: Date,
  exchange: string
): Transaction {
  const rcvQty = parseDecimal(row[mapping.receivedQuantity!] || "") ?? 0;
  const rcvCurrency = (row[mapping.receivedCurrency!] || "").trim().toUpperCase();
  const sntQty = parseDecimal(row[mapping.sentQuantity!] || "") ?? 0;
  const sntCurrency = (row[mapping.sentCurrency!] || "").trim().toUpperCase();

  // Determine type
  let transType: TransactionType;
  if (mapping.type && row[mapping.type]?.trim()) {
    const parsed = parseTransactionType(row[mapping.type]);
    if (parsed) { transType = parsed; } else { transType = mapping.defaultType || TransactionType.Buy; }
  } else if (rcvCurrency === "BTC" && sntQty === 0) {
    transType = TransactionType.TransferIn;
  } else if (sntCurrency === "BTC" && rcvQty === 0) {
    transType = TransactionType.TransferOut;
  } else if (rcvCurrency === "BTC" && ["USD", "USDT", "USDC"].includes(sntCurrency)) {
    transType = TransactionType.Buy;
  } else if (sntCurrency === "BTC" && ["USD", "USDT", "USDC"].includes(rcvCurrency)) {
    transType = TransactionType.Sell;
  } else if (rcvCurrency === "BTC") {
    transType = TransactionType.Buy;
  } else if (sntCurrency === "BTC") {
    transType = TransactionType.Sell;
  } else {
    transType = mapping.defaultType || TransactionType.Buy;
  }

  // Parse fee
  let fee = 0;
  if (mapping.fee && row[mapping.fee]?.trim()) {
    fee = Math.abs(parseDecimal(row[mapping.fee]) ?? 0);
  }

  let amountBTC: number, totalUSD: number, pricePerBTC: number;
  if (transType === TransactionType.Buy || transType === TransactionType.TransferIn) {
    amountBTC = Math.abs(rcvQty);
    totalUSD = Math.abs(sntQty);
  } else {
    amountBTC = Math.abs(sntQty);
    totalUSD = Math.abs(rcvQty);
  }

  // Apply fee: buys increase cost basis, sells reduce proceeds.
  // Skipped when the user has flagged the amounts as already fee-inclusive
  // (dual-column files have no single "total" header to auto-detect from, so this
  // relies on the explicit override in the mapping editor).
  if (fee > 0 && !resolveTotalIncludesFee(mapping)) {
    if (transType === TransactionType.Buy) {
      totalUSD = totalUSD + fee;
    } else if (transType === TransactionType.Sell) {
      totalUSD = Math.max(0, totalUSD - fee);
    }
  }

  pricePerBTC = amountBTC > 0 && totalUSD > 0 ? totalUSD / amountBTC : 0;

  if (amountBTC <= 0) throw new Error("BTC amount is zero");

  const notes = mapping.notes && row[mapping.notes] ? row[mapping.notes].slice(0, 100) : "";

  // The user-entered exchange name always wins — it's the canonical wallet/exchange
  // name for IRS per-wallet cost basis tracking. CSV column values are ignored.
  const finalExchange = exchange;

  // Income classification
  const typeStr = mapping.type && row[mapping.type]?.trim() ? row[mapping.type].trim() : "";
  const incomeType = typeStr ? parseIncomeType(typeStr) : undefined;

  return createTransaction({
    date: date.toISOString(),
    transactionType: transType,
    amountBTC,
    pricePerBTC,
    totalUSD,
    fee: fee > 0 ? fee : undefined,
    exchange: finalExchange,
    wallet: finalExchange,
    incomeType: incomeType || undefined,
    notes,
  });
}

function parseStandardTransaction(
  row: Record<string, string>,
  mapping: ColumnMapping,
  date: Date,
  exchange: string
): Transaction {
  // Type
  let transType: TransactionType;
  if (mapping.type && row[mapping.type]?.trim()) {
    const parsed = parseTransactionType(row[mapping.type]);
    if (!parsed) throw new Error(`Unknown transaction type: ${row[mapping.type]}`);
    transType = parsed;
  } else {
    transType = mapping.defaultType || TransactionType.Buy;
  }

  // Amount
  if (!mapping.amount || !row[mapping.amount]?.trim()) throw new Error("Missing amount");
  const amountBTC = parseDecimal(row[mapping.amount]);
  if (amountBTC === null || amountBTC === 0) throw new Error(`Invalid number: ${row[mapping.amount]}`);

  // Price
  let price = 0;
  if (mapping.price && row[mapping.price]?.trim()) {
    price = parseDecimal(row[mapping.price]) ?? 0;
  }

  // Total
  let total = 0;
  if (mapping.total && row[mapping.total]?.trim()) {
    total = Math.abs(parseDecimal(row[mapping.total]) ?? 0);
  }

  // Parse fee
  let fee = 0;
  if (mapping.fee && row[mapping.fee]?.trim()) {
    fee = Math.abs(parseDecimal(row[mapping.fee]) ?? 0);
  }

  // Calculate missing values
  if (total === 0 && price > 0 && Math.abs(amountBTC) > 0) {
    total = Math.abs(amountBTC) * price;
  }
  if (price === 0 && total > 0 && Math.abs(amountBTC) > 0) {
    price = total / Math.abs(amountBTC);
  }

  // Apply fee to total: for buys, fee increases cost basis; for sells, fee reduces proceeds.
  // SKIPPED when the mapped total column already includes fees (e.g. Coinbase's
  // "Total (inclusive of fees and/or spread)") — the fee is already inside that number,
  // and applying it again double-counts it on every imported row.
  const totalAlreadyIncludesFee = resolveTotalIncludesFee(mapping);
  if (fee > 0) {
    if (!totalAlreadyIncludesFee) {
      if (transType === TransactionType.Buy) {
        total = total + fee;
      } else if (transType === TransactionType.Sell) {
        total = Math.max(0, total - fee);
      }
    }
    // Recalculate effective price per BTC so it stays consistent with the total,
    // whether the fee was just applied or was already baked in.
    if (Math.abs(amountBTC) > 0 && total > 0) {
      price = total / Math.abs(amountBTC);
    }
  }

  const notes = mapping.notes && row[mapping.notes] ? row[mapping.notes].slice(0, 100) : "";

  // The user-entered exchange name always wins — it's the canonical wallet/exchange
  // name for IRS per-wallet cost basis tracking. CSV column values are ignored.
  const finalExchange = exchange;

  // Income classification
  const typeStr = mapping.type && row[mapping.type]?.trim() ? row[mapping.type].trim() : "";
  const incomeType = typeStr ? parseIncomeType(typeStr) : undefined;

  return createTransaction({
    date: date.toISOString(),
    transactionType: transType,
    amountBTC: Math.abs(amountBTC),
    pricePerBTC: price,
    totalUSD: total,
    fee: fee > 0 ? fee : undefined,
    exchange: finalExchange,
    wallet: finalExchange,
    incomeType: incomeType || undefined,
    notes,
  });
}

/** Compute SHA-256 hash of a string */
export async function computeHash(content: string): Promise<string> {
  const data = new TextEncoder().encode(content);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, "0")).join("");
}
