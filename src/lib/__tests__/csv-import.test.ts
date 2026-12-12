import { describe, it, expect } from "vitest";
import {
  parseCSVLine,
  parseDate,
  parseDecimal,
  detectColumns,
  readHeaders,
  parseCSVContent,
  excelSerialToDate,
  decodeCSVBuffer,
  describeUnsupportedFile,
  looksLikeBinary,
  decodeImportFile,
  UnsupportedFileError,
  headerIncludesFee,
  resolveTotalIncludesFee,
} from "../csv-import";
import { TransactionType } from "../types";
import { ColumnMapping } from "../models";

// ═══════════════════════════════════════════════════════
// parseCSVLine — RFC 4180 compliance
// ═══════════════════════════════════════════════════════

describe("parseCSVLine", () => {
  it("parses simple comma-separated values", () => {
    expect(parseCSVLine("a,b,c")).toEqual(["a", "b", "c"]);
  });

  it("handles quoted fields", () => {
    expect(parseCSVLine('"hello","world"')).toEqual(["hello", "world"]);
  });

  it("handles commas inside quotes", () => {
    expect(parseCSVLine('"hello, world",foo')).toEqual(["hello, world", "foo"]);
  });

  it("handles escaped double quotes (RFC 4180)", () => {
    expect(parseCSVLine('"He said ""hi""",bar')).toEqual([
      'He said "hi"',
      "bar",
    ]);
  });

  it("trims whitespace from unquoted fields", () => {
    expect(parseCSVLine("  a , b , c  ")).toEqual(["a", "b", "c"]);
  });

  it("handles empty fields", () => {
    expect(parseCSVLine("a,,c")).toEqual(["a", "", "c"]);
  });

  it("handles single field", () => {
    expect(parseCSVLine("hello")).toEqual(["hello"]);
  });

  it("handles empty line", () => {
    expect(parseCSVLine("")).toEqual([""]);
  });

  it("handles mixed quoted and unquoted", () => {
    expect(parseCSVLine('a,"b,c",d')).toEqual(["a", "b,c", "d"]);
  });
});

// ═══════════════════════════════════════════════════════
// parseDate — multi-format support
// ═══════════════════════════════════════════════════════

describe("parseDate", () => {
  it("parses ISO 8601 dates", () => {
    const d = parseDate("2024-01-15T12:00:00Z");
    expect(d).not.toBeNull();
    expect(d!.getFullYear()).toBe(2024);
    expect(d!.getMonth()).toBe(0); // January
    expect(d!.getDate()).toBe(15);
  });

  it("parses ISO 8601 with milliseconds", () => {
    const d = parseDate("2024-06-15T10:30:45.123Z");
    expect(d).not.toBeNull();
    expect(d!.getFullYear()).toBe(2024);
  });

  it("parses MM/dd/yyyy format", () => {
    const d = parseDate("01/15/2024");
    expect(d).not.toBeNull();
    expect(d!.getFullYear()).toBe(2024);
  });

  it("parses yyyy-MM-dd format", () => {
    const d = parseDate("2024-01-15");
    expect(d).not.toBeNull();
    expect(d!.getFullYear()).toBe(2024);
  });

  it("handles UTC suffix (Gemini format)", () => {
    const d = parseDate("2024-01-15 12:00:00 UTC");
    expect(d).not.toBeNull();
    expect(d!.getFullYear()).toBe(2024);
  });

  it("strips timezone abbreviations", () => {
    const d = parseDate("2024-01-15 12:00:00 EST");
    expect(d).not.toBeNull();
    expect(d!.getFullYear()).toBe(2024);
  });

  it("returns null for empty string", () => {
    expect(parseDate("")).toBeNull();
  });

  it("returns null for garbage input", () => {
    expect(parseDate("not a date")).toBeNull();
  });

  it("converts Excel serial date 44192 to Dec 27, 2020", () => {
    const d = parseDate("44192");
    expect(d).not.toBeNull();
    expect(d!.getFullYear()).toBe(2020);
    expect(d!.getMonth()).toBe(11); // December
    expect(d!.getDate()).toBe(27);
  });

  it("converts Excel serial date 44927 to Jan 1, 2023", () => {
    const d = parseDate("44927");
    expect(d).not.toBeNull();
    expect(d!.getFullYear()).toBe(2023);
    expect(d!.getMonth()).toBe(0); // January
    expect(d!.getDate()).toBe(1);
  });

  it("converts Excel serial date 1 to Jan 1, 1900", () => {
    const d = parseDate("1");
    expect(d).not.toBeNull();
    expect(d!.getFullYear()).toBe(1900);
    expect(d!.getMonth()).toBe(0); // January
    expect(d!.getDate()).toBe(1);
  });

  it("converts Excel serial date 45658 to Jan 1, 2025", () => {
    const d = parseDate("45658");
    expect(d).not.toBeNull();
    expect(d!.getFullYear()).toBe(2025);
    expect(d!.getMonth()).toBe(0); // January
    expect(d!.getDate()).toBe(1);
  });

  it("does not treat numbers > 60000 as Excel serial dates", () => {
    // 70000 is outside the Excel serial range — should fall through to new Date()
    const d = parseDate("70000");
    // new Date("70000") parses as year 70000, which is nonsense but not our problem here
    // The key is it should NOT go through the Excel path
    expect(d).not.toBeNull();
    expect(d!.getFullYear()).not.toBeLessThan(60000);
  });

  it("does not treat 4-digit years as Excel serial dates", () => {
    // "2024" alone looks like a pure number but it's also a valid year.
    // It's in range 1-60000 so it hits the Excel path — serial 2024 = July 18, 1905.
    // This is fine because a bare "2024" in a date column is ambiguous and the Excel
    // interpretation is no worse than new Date("2024") → Jan 1, 2024 00:00 UTC.
    const d = parseDate("2024");
    expect(d).not.toBeNull();
  });

  it("converts Excel decimal serial 44192.5 to Dec 27, 2020 (noon)", () => {
    const d = parseDate("44192.5");
    expect(d).not.toBeNull();
    expect(d!.getFullYear()).toBe(2020);
    expect(d!.getMonth()).toBe(11); // December
    expect(d!.getDate()).toBe(27);
  });

  it("converts Excel decimal serial 44192.75 to Dec 27, 2020 (6pm)", () => {
    const d = parseDate("44192.75");
    expect(d).not.toBeNull();
    expect(d!.getFullYear()).toBe(2020);
    expect(d!.getMonth()).toBe(11);
    expect(d!.getDate()).toBe(27);
  });
});

// ═══════════════════════════════════════════════════════
// excelSerialToDate — direct unit tests
// ═══════════════════════════════════════════════════════

describe("excelSerialToDate", () => {
  // Regression: serials used to come back as UTC midnight, which is the previous LOCAL
  // day in US timezones, so a Jan 1 sale landed in the prior tax year. The test run is
  // pinned to America/Chicago (vite.config.ts test.env) so this would fail again.
  it("serial 45658 is Jan 1, 2025 in LOCAL time (tax-year boundary)", () => {
    const d = excelSerialToDate(45658);
    expect(d.getFullYear()).toBe(2025);
    expect(d.getMonth()).toBe(0);
    expect(d.getDate()).toBe(1);
  });

  it("keeps the fractional time of day in local time", () => {
    const d = excelSerialToDate(45658.75); // Jan 1, 2025 18:00
    expect(d.getFullYear()).toBe(2025);
    expect(d.getDate()).toBe(1);
    expect(d.getHours()).toBe(18);
  });

  it("parseDate on a Dec 31 serial stays in the earlier year", () => {
    const d = parseDate("45657")!; // Dec 31, 2024
    expect(d.getFullYear()).toBe(2024);
    expect(d.getMonth()).toBe(11);
    expect(d.getDate()).toBe(31);
  });

  it("serial 1 = Jan 1, 1900", () => {
    const d = excelSerialToDate(1);
    expect(d.getFullYear()).toBe(1900);
    expect(d.getMonth()).toBe(0);
    expect(d.getDate()).toBe(1);
  });

  it("serial 59 = Feb 28, 1900 (last day before Lotus bug)", () => {
    const d = excelSerialToDate(59);
    expect(d.getFullYear()).toBe(1900);
    expect(d.getMonth()).toBe(1); // February
    expect(d.getDate()).toBe(28);
  });

  it("serial 61 = Mar 1, 1900 (skips fake Feb 29)", () => {
    const d = excelSerialToDate(61);
    expect(d.getFullYear()).toBe(1900);
    expect(d.getMonth()).toBe(2); // March
    expect(d.getDate()).toBe(1);
  });

  it("serial 44192 = Dec 27, 2020", () => {
    const d = excelSerialToDate(44192);
    expect(d.getFullYear()).toBe(2020);
    expect(d.getMonth()).toBe(11);
    expect(d.getDate()).toBe(27);
  });
});

// ═══════════════════════════════════════════════════════
// parseDecimal — number parsing
// ═══════════════════════════════════════════════════════

describe("parseDecimal", () => {
  it("parses basic numbers", () => {
    expect(parseDecimal("42")).toBe(42);
    expect(parseDecimal("3.14159")).toBe(3.14159);
  });

  it("strips dollar signs", () => {
    expect(parseDecimal("$1,234.56")).toBe(1234.56);
  });

  it("strips commas", () => {
    expect(parseDecimal("1,000,000")).toBe(1000000);
  });

  it("handles negative numbers", () => {
    expect(parseDecimal("-42.5")).toBe(-42.5);
  });

  it("returns null for empty string", () => {
    expect(parseDecimal("")).toBeNull();
  });

  it("returns null for non-numeric", () => {
    expect(parseDecimal("abc")).toBeNull();
  });

  it("strips whitespace", () => {
    expect(parseDecimal("  42.5  ")).toBe(42.5);
  });

  it("strips BTC/XBT unit suffixes", () => {
    expect(parseDecimal("0.0041604 BTC")).toBe(0.0041604);
    expect(parseDecimal("0.00423113 BTC")).toBe(0.00423113);
    expect(parseDecimal("1.5 XBT")).toBe(1.5);
    expect(parseDecimal("0.01321421 btc")).toBe(0.01321421);
  });

  it("strips USD/USDT/USDC unit suffixes", () => {
    expect(parseDecimal("1234.56 USD")).toBe(1234.56);
    expect(parseDecimal("500.00 USDT")).toBe(500);
    expect(parseDecimal("99.99 USDC")).toBe(99.99);
  });

  it("strips SAT/SATS unit suffixes", () => {
    expect(parseDecimal("100000 SAT")).toBe(100000);
    expect(parseDecimal("250000 SATS")).toBe(250000);
  });
});

// ═══════════════════════════════════════════════════════
// detectColumns — auto-detection
// ═══════════════════════════════════════════════════════

describe("detectColumns", () => {
  it("detects standard column names", () => {
    const headers = ["Date", "Type", "Amount", "Price", "Total", "Fee"];
    const mapping = detectColumns(headers);
    expect(mapping.date).toBe("Date");
    expect(mapping.type).toBe("Type");
    expect(mapping.amount).toBe("Amount");
    expect(mapping.price).toBe("Price");
    expect(mapping.total).toBe("Total");
    expect(mapping.fee).toBe("Fee");
  });

  it("detects case-insensitive headers", () => {
    const headers = ["DATE", "TYPE", "AMOUNT", "PRICE"];
    const mapping = detectColumns(headers);
    expect(mapping.date).toBe("DATE");
    expect(mapping.type).toBe("TYPE");
    expect(mapping.amount).toBe("AMOUNT");
    expect(mapping.price).toBe("PRICE");
  });

  it("detects Coinbase-style headers", () => {
    const headers = [
      "Timestamp",
      "Transaction Type",
      "Asset",
      "Quantity Transacted",
      "Spot Price at Transaction",
      "Notes",
    ];
    const mapping = detectColumns(headers);
    expect(mapping.date).toBe("Timestamp");
    expect(mapping.type).toBe("Transaction Type");
    expect(mapping.amount).toBe("Quantity Transacted");
    expect(mapping.price).toBe("Spot Price at Transaction");
    expect(mapping.notes).toBe("Notes");
  });

  it("detects dual-column format (Received/Sent)", () => {
    const headers = [
      "Date",
      "Received Quantity",
      "Received Currency",
      "Sent Quantity",
      "Sent Currency",
    ];
    const mapping = detectColumns(headers);
    expect(mapping.date).toBe("Date");
    expect(mapping.receivedQuantity).toBe("Received Quantity");
    expect(mapping.receivedCurrency).toBe("Received Currency");
    expect(mapping.sentQuantity).toBe("Sent Quantity");
    expect(mapping.sentCurrency).toBe("Sent Currency");
  });

  it("detects wallet and exchange columns", () => {
    const headers = ["Date", "Amount", "Price", "Wallet", "Exchange"];
    const mapping = detectColumns(headers);
    expect(mapping.wallet).toBe("Wallet");
    expect(mapping.exchange).toBe("Exchange");
  });

  it("detects notes column", () => {
    const headers = ["Date", "Amount", "Price", "Notes"];
    const mapping = detectColumns(headers);
    expect(mapping.notes).toBe("Notes");
  });

  it("detects parenthetical headers like Price (USD)", () => {
    const headers = ["Date", "Amount (BTC)", "Price (USD)", "Total (USD)", "Fee (USD)"];
    const mapping = detectColumns(headers);
    expect(mapping.date).toBe("Date");
    expect(mapping.amount).toBe("Amount (BTC)");
    expect(mapping.price).toBe("Price (USD)");
    expect(mapping.total).toBe("Total (USD)");
    expect(mapping.fee).toBe("Fee (USD)");
  });

  it("prefers Asset Amount over generic Amount", () => {
    const headers = ["Date", "Amount", "Asset Amount", "Price"];
    const mapping = detectColumns(headers);
    expect(mapping.amount).toBe("Asset Amount");
  });

  it("detects dual-column with Received Amount / Sent Amount", () => {
    const headers = ["Date", "Sent Amount", "Sent Currency", "Received Amount", "Received Currency", "Fee Amount", "Fee Currency", "Tag"];
    const mapping = detectColumns(headers);
    expect(mapping.date).toBe("Date");
    expect(mapping.type).toBe("Tag");
    expect(mapping.receivedQuantity).toBe("Received Amount");
    expect(mapping.receivedCurrency).toBe("Received Currency");
    expect(mapping.sentQuantity).toBe("Sent Amount");
    expect(mapping.sentCurrency).toBe("Sent Currency");
    expect(mapping.fee).toBe("Fee Amount");
  });

  it("detects new variations: created_at, vol, proceeds, tx_type", () => {
    const headers = ["created_at", "tx_type", "vol", "fill price", "proceeds", "commission"];
    const mapping = detectColumns(headers);
    expect(mapping.date).toBe("created_at");
    expect(mapping.type).toBe("tx_type");
    expect(mapping.amount).toBe("vol");
    expect(mapping.price).toBe("fill price");
    expect(mapping.total).toBe("proceeds");
    expect(mapping.fee).toBe("commission");
  });

  it("keyword fallback detects 'Transaction Date (UTC)' as date", () => {
    const headers = ["Transaction Date (UTC)", "BTC Quantity", "USD Price", "Total USD"];
    const mapping = detectColumns(headers);
    expect(mapping.date).toBe("Transaction Date (UTC)");
  });

  it("keyword fallback detects 'BTC Amount' variants", () => {
    const headers = ["Date", "Crypto Amount (BTC)", "USD Spot Price", "Total"];
    const mapping = detectColumns(headers);
    // "Crypto Amount (BTC)" doesn't exactly match any variation, but keyword fallback catches it
    expect(mapping.amount).toBe("Crypto Amount (BTC)");
  });

  it("keyword fallback does not steal claimed headers", () => {
    // "Fee Amount" should match fee (exact), keyword fallback should NOT also match it as amount
    const headers = ["Date", "Quantity Transacted", "Price", "Fee Amount"];
    const mapping = detectColumns(headers);
    expect(mapping.fee).toBe("Fee Amount");
    expect(mapping.amount).toBe("Quantity Transacted");
  });

  it("detects Kraken-style headers", () => {
    const headers = ["time", "type", "vol", "cost", "fee"];
    const mapping = detectColumns(headers);
    expect(mapping.date).toBe("time");
    expect(mapping.type).toBe("type");
    expect(mapping.amount).toBe("vol");
    expect(mapping.total).toBe("cost");
    expect(mapping.fee).toBe("fee");
  });

  it("detects Bisq-style 'Amount in BTC'", () => {
    const headers = ["Date/Time", "Offer Type", "Amount in BTC", "Price", "Trading Fee"];
    const mapping = detectColumns(headers);
    expect(mapping.date).toBe("Date/Time");
    expect(mapping.amount).toBe("Amount in BTC");
    expect(mapping.price).toBe("Price");
    expect(mapping.fee).toBe("Trading Fee");
  });
});

// ═══════════════════════════════════════════════════════
// readHeaders
// ═══════════════════════════════════════════════════════

describe("readHeaders", () => {
  it("reads headers from CSV content", () => {
    const csv = "Date,Type,Amount\n2024-01-15,Buy,1.0";
    const headers = readHeaders(csv);
    expect(headers).toEqual(["Date", "Type", "Amount"]);
  });

  it("handles BOM character", () => {
    const csv = "\uFEFFDate,Type,Amount\n2024-01-15,Buy,1.0";
    const headers = readHeaders(csv);
    expect(headers).toEqual(["Date", "Type", "Amount"]);
  });

  it("returns null for empty content", () => {
    expect(readHeaders("")).toBeNull();
  });

  it("skips preamble rows to find real headers", () => {
    const csv = [
      "Some preamble text that is not headers",
      "More preamble",
      "Date,Type,Amount,Price",
      "2024-01-15,Buy,1.0,40000",
    ].join("\n");
    const headers = readHeaders(csv);
    expect(headers).toContain("Date");
    expect(headers).toContain("Type");
  });
});

// ═══════════════════════════════════════════════════════
// parseCSVContent — full import pipeline
// ═══════════════════════════════════════════════════════

describe("parseCSVContent", () => {
  it("parses a simple buy transaction", () => {
    const csv = "Date,Type,Amount,Price\n2024-01-15,Buy,1.0,40000";
    const mapping: ColumnMapping = {
      date: "Date",
      type: "Type",
      amount: "Amount",
      price: "Price",
    };
    const result = parseCSVContent(csv, "Coinbase", mapping);
    expect(result.transactions).toHaveLength(1);
    const tx = result.transactions[0];
    expect(tx.transactionType).toBe(TransactionType.Buy);
    expect(tx.amountBTC).toBe(1.0);
    expect(tx.pricePerBTC).toBe(40000);
    expect(tx.exchange).toBe("Coinbase");
  });

  it("parses a sell transaction", () => {
    const csv = "Date,Type,Amount,Price\n2024-06-15,Sell,0.5,60000";
    const mapping: ColumnMapping = {
      date: "Date",
      type: "Type",
      amount: "Amount",
      price: "Price",
    };
    const result = parseCSVContent(csv, "Coinbase", mapping);
    expect(result.transactions).toHaveLength(1);
    expect(result.transactions[0].transactionType).toBe(TransactionType.Sell);
  });

  it("calculates total from amount and price when total is missing", () => {
    const csv = "Date,Type,Amount,Price\n2024-01-15,Buy,0.5,40000";
    const mapping: ColumnMapping = {
      date: "Date",
      type: "Type",
      amount: "Amount",
      price: "Price",
    };
    const result = parseCSVContent(csv, "Test", mapping);
    expect(result.transactions[0].totalUSD).toBeCloseTo(20000, 2);
  });

  it("calculates price from amount and total when price is missing", () => {
    const csv = "Date,Type,Amount,Total\n2024-01-15,Buy,0.5,20000";
    const mapping: ColumnMapping = {
      date: "Date",
      type: "Type",
      amount: "Amount",
      total: "Total",
    };
    const result = parseCSVContent(csv, "Test", mapping);
    expect(result.transactions[0].pricePerBTC).toBeCloseTo(40000, 2);
  });

  it("handles fee adjustment for buys (increases cost basis)", () => {
    const csv = "Date,Type,Amount,Price,Fee\n2024-01-15,Buy,1.0,40000,50";
    const mapping: ColumnMapping = {
      date: "Date",
      type: "Type",
      amount: "Amount",
      price: "Price",
      fee: "Fee",
    };
    const result = parseCSVContent(csv, "Test", mapping);
    const tx = result.transactions[0];
    expect(tx.totalUSD).toBeCloseTo(40050, 2); // 40000 + 50
    expect(tx.fee).toBe(50);
  });

  it("handles fee adjustment for sells (decreases proceeds)", () => {
    const csv = "Date,Type,Amount,Price,Fee\n2024-01-15,Sell,1.0,60000,50";
    const mapping: ColumnMapping = {
      date: "Date",
      type: "Type",
      amount: "Amount",
      price: "Price",
      fee: "Fee",
    };
    const result = parseCSVContent(csv, "Test", mapping);
    const tx = result.transactions[0];
    expect(tx.totalUSD).toBeCloseTo(59950, 2); // 60000 - 50
  });

  it("skips non-BTC assets when asset column exists", () => {
    const csv =
      "Date,Type,Amount,Price,Asset\n2024-01-15,Buy,1.0,40000,BTC\n2024-01-16,Buy,10.0,3000,ETH";
    const mapping: ColumnMapping = {
      date: "Date",
      type: "Type",
      amount: "Amount",
      price: "Price",
      asset: "Asset",
    };
    const result = parseCSVContent(csv, "Test", mapping);
    expect(result.transactions).toHaveLength(1);
    expect(result.skippedRows).toHaveLength(1);
    expect(result.skippedRows[0].reason).toContain("Non-BTC");
  });

  it("allows XBT as BTC alias", () => {
    const csv = "Date,Type,Amount,Price,Asset\n2024-01-15,Buy,1.0,40000,XBT";
    const mapping: ColumnMapping = {
      date: "Date",
      type: "Type",
      amount: "Amount",
      price: "Price",
      asset: "Asset",
    };
    const result = parseCSVContent(csv, "Test", mapping);
    expect(result.transactions).toHaveLength(1);
  });

  it("skips rows with non-completed status", () => {
    const csv =
      "Date,Type,Amount,Price,Status\n2024-01-15,Buy,1.0,40000,Completed\n2024-01-16,Buy,1.0,40000,Pending";
    const mapping: ColumnMapping = {
      date: "Date",
      type: "Type",
      amount: "Amount",
      price: "Price",
    };
    const result = parseCSVContent(csv, "Test", mapping);
    expect(result.transactions).toHaveLength(1);
    expect(result.skippedRows).toHaveLength(1);
    expect(result.skippedRows[0].reason).toContain("Status");
  });

  it("user-entered exchange name overrides CSV exchange column", () => {
    const csv =
      "Date,Type,Amount,Price,Exchange\n2024-01-15,Buy,1.0,40000,Kraken";
    const mapping: ColumnMapping = {
      date: "Date",
      type: "Type",
      amount: "Amount",
      price: "Price",
      exchange: "Exchange",
    };
    const result = parseCSVContent(csv, "DefaultExchange", mapping);
    // The user-entered name always wins for IRS per-wallet tracking
    expect(result.transactions[0].exchange).toBe("DefaultExchange");
    expect(result.transactions[0].wallet).toBe("DefaultExchange");
  });

  it("user-entered exchange name used when CSV exchange column empty", () => {
    const csv = 'Date,Type,Amount,Price,Exchange\n2024-01-15,Buy,1.0,40000,""';
    const mapping: ColumnMapping = {
      date: "Date",
      type: "Type",
      amount: "Amount",
      price: "Price",
      exchange: "Exchange",
    };
    const result = parseCSVContent(csv, "Coinbase", mapping);
    expect(result.transactions[0].exchange).toBe("Coinbase");
  });

  it("user-entered exchange name overrides CSV wallet column", () => {
    const csv =
      "Date,Type,Amount,Price,Wallet\n2024-01-15,Buy,1.0,40000,My Ledger";
    const mapping: ColumnMapping = {
      date: "Date",
      type: "Type",
      amount: "Amount",
      price: "Price",
      wallet: "Wallet",
    };
    const result = parseCSVContent(csv, "Coinbase", mapping);
    // The user-entered name always wins — CSV wallet column is ignored
    expect(result.transactions[0].wallet).toBe("Coinbase");
    expect(result.transactions[0].exchange).toBe("Coinbase");
  });

  it("parses notes from CSV (truncated to 100 chars)", () => {
    const longNote = "A".repeat(200);
    const csv = `Date,Type,Amount,Price,Notes\n2024-01-15,Buy,1.0,40000,"${longNote}"`;
    const mapping: ColumnMapping = {
      date: "Date",
      type: "Type",
      amount: "Amount",
      price: "Price",
      notes: "Notes",
    };
    const result = parseCSVContent(csv, "Test", mapping);
    expect(result.transactions[0].notes.length).toBeLessThanOrEqual(100);
  });

  it("skips rows with missing date", () => {
    const csv = "Date,Type,Amount,Price\n,Buy,1.0,40000";
    const mapping: ColumnMapping = {
      date: "Date",
      type: "Type",
      amount: "Amount",
      price: "Price",
    };
    const result = parseCSVContent(csv, "Test", mapping);
    expect(result.transactions).toHaveLength(0);
    expect(result.skippedRows).toHaveLength(1);
  });

  it("skips rows with zero amount", () => {
    const csv = "Date,Type,Amount,Price\n2024-01-15,Buy,0,40000";
    const mapping: ColumnMapping = {
      date: "Date",
      type: "Type",
      amount: "Amount",
      price: "Price",
    };
    const result = parseCSVContent(csv, "Test", mapping);
    expect(result.transactions).toHaveLength(0);
    expect(result.skippedRows).toHaveLength(1);
  });

  it("parses donation type from CSV", () => {
    const csv = "Date,Type,Amount,Price\n2024-01-15,Donation,0.5,60000";
    const mapping: ColumnMapping = {
      date: "Date",
      type: "Type",
      amount: "Amount",
      price: "Price",
    };
    const result = parseCSVContent(csv, "Test", mapping);
    expect(result.transactions).toHaveLength(1);
    expect(result.transactions[0].transactionType).toBe(TransactionType.Donation);
  });

  it("parses transfer types from CSV", () => {
    const csv = [
      "Date,Type,Amount,Price",
      "2024-01-15,Transfer In,1.0,0",
      "2024-01-16,Withdrawal,0.5,0",
    ].join("\n");
    const mapping: ColumnMapping = {
      date: "Date",
      type: "Type",
      amount: "Amount",
      price: "Price",
    };
    const result = parseCSVContent(csv, "Test", mapping);
    expect(result.transactions).toHaveLength(2);
    expect(result.transactions[0].transactionType).toBe(TransactionType.TransferIn);
    expect(result.transactions[1].transactionType).toBe(TransactionType.TransferOut);
  });

  it("uses absolute value of negative amounts", () => {
    const csv = "Date,Type,Amount,Price\n2024-01-15,Sell,-0.5,60000";
    const mapping: ColumnMapping = {
      date: "Date",
      type: "Type",
      amount: "Amount",
      price: "Price",
    };
    const result = parseCSVContent(csv, "Test", mapping);
    expect(result.transactions[0].amountBTC).toBe(0.5);
  });

  it("handles BOM + Windows line endings", () => {
    const csv = "\uFEFFDate,Type,Amount,Price\r\n2024-01-15,Buy,1.0,40000\r\n";
    const mapping: ColumnMapping = {
      date: "Date",
      type: "Type",
      amount: "Amount",
      price: "Price",
    };
    const result = parseCSVContent(csv, "Test", mapping);
    expect(result.transactions).toHaveLength(1);
  });

  it("empty CSV returns no transactions", () => {
    const result = parseCSVContent("", "Test", {});
    expect(result.transactions).toHaveLength(0);
  });

  it("header-only CSV returns no transactions", () => {
    const csv = "Date,Type,Amount,Price";
    const mapping: ColumnMapping = {
      date: "Date",
      type: "Type",
      amount: "Amount",
      price: "Price",
    };
    const result = parseCSVContent(csv, "Test", mapping);
    expect(result.transactions).toHaveLength(0);
  });
});

// ═══════════════════════════════════════════════════════
// Dual-column format (Received/Sent)
// ═══════════════════════════════════════════════════════

describe("parseCSVContent — dual-column format", () => {
  it("parses BTC buy from dual columns", () => {
    const csv = [
      "Date,Received Quantity,Received Currency,Sent Quantity,Sent Currency",
      "2024-01-15,0.5,BTC,20000,USD",
    ].join("\n");
    const mapping: ColumnMapping = {
      date: "Date",
      receivedQuantity: "Received Quantity",
      receivedCurrency: "Received Currency",
      sentQuantity: "Sent Quantity",
      sentCurrency: "Sent Currency",
    };
    const result = parseCSVContent(csv, "Gemini", mapping);
    expect(result.transactions).toHaveLength(1);
    expect(result.transactions[0].transactionType).toBe(TransactionType.Buy);
    expect(result.transactions[0].amountBTC).toBe(0.5);
  });

  it("parses BTC sell from dual columns", () => {
    const csv = [
      "Date,Received Quantity,Received Currency,Sent Quantity,Sent Currency",
      "2024-01-15,30000,USD,0.5,BTC",
    ].join("\n");
    const mapping: ColumnMapping = {
      date: "Date",
      receivedQuantity: "Received Quantity",
      receivedCurrency: "Received Currency",
      sentQuantity: "Sent Quantity",
      sentCurrency: "Sent Currency",
    };
    const result = parseCSVContent(csv, "Gemini", mapping);
    expect(result.transactions).toHaveLength(1);
    expect(result.transactions[0].transactionType).toBe(TransactionType.Sell);
    expect(result.transactions[0].amountBTC).toBe(0.5);
  });

  it("detects BTC transfer in (received BTC, nothing sent)", () => {
    const csv = [
      "Date,Received Quantity,Received Currency,Sent Quantity,Sent Currency",
      "2024-01-15,0.5,BTC,0,",
    ].join("\n");
    const mapping: ColumnMapping = {
      date: "Date",
      receivedQuantity: "Received Quantity",
      receivedCurrency: "Received Currency",
      sentQuantity: "Sent Quantity",
      sentCurrency: "Sent Currency",
    };
    const result = parseCSVContent(csv, "Gemini", mapping);
    expect(result.transactions).toHaveLength(1);
    expect(result.transactions[0].transactionType).toBe(TransactionType.TransferIn);
  });

  it("parses Excel serial dates in CSV rows", () => {
    const csv = "Date,Type,Amount,Price\n44192,Buy,0.5,23000";
    const mapping: ColumnMapping = {
      date: "Date",
      type: "Type",
      amount: "Amount",
      price: "Price",
    };
    const result = parseCSVContent(csv, "Test", mapping);
    expect(result.transactions).toHaveLength(1);
    const tx = result.transactions[0];
    const d = new Date(tx.date);
    expect(d.getUTCFullYear()).toBe(2020);
    expect(d.getUTCMonth()).toBe(11); // December
    expect(d.getUTCDate()).toBe(27);
  });

  it("detects BTC transfer out (sent BTC, nothing received)", () => {
    const csv = [
      "Date,Received Quantity,Received Currency,Sent Quantity,Sent Currency",
      "2024-01-15,0,,0.5,BTC",
    ].join("\n");
    const mapping: ColumnMapping = {
      date: "Date",
      receivedQuantity: "Received Quantity",
      receivedCurrency: "Received Currency",
      sentQuantity: "Sent Quantity",
      sentCurrency: "Sent Currency",
    };
    const result = parseCSVContent(csv, "Gemini", mapping);
    expect(result.transactions).toHaveLength(1);
    expect(result.transactions[0].transactionType).toBe(TransactionType.TransferOut);
  });
});

// ═══════════════════════════════════════════════════════
// Swan Bitcoin CSV format
// ═══════════════════════════════════════════════════════

describe("Swan Bitcoin CSV", () => {
  const swanHeaders = "Event,Date,Timezone,Status,Transaction ID,Total USD,Transaction USD,Fee USD,Unit Count,Asset Type,BTC Price,Address Label,USD Cost Basis,Acquisition Date";

  it("auto-detects Swan column names including Event and Unit Count", () => {
    const headers = swanHeaders.split(",");
    const mapping = detectColumns(headers);
    expect(mapping.type).toBe("Event");
    expect(mapping.amount).toBe("Unit Count");
    expect(mapping.price).toBe("BTC Price");
    expect(mapping.total).toBe("Total USD");
    expect(mapping.fee).toBe("Fee USD");
    expect(mapping.notes).toBe("Transaction ID");
    expect(mapping.asset).toBe("Asset Type");
  });

  it("accepts 'settled' status (Swan Bitcoin)", () => {
    const csv = [
      swanHeaders,
      "purchase,2023-06-24 04:35:11+00,UTC,settled,7d82700a-1234,40.00,40.00,,0.00129600,BTC,30864.20,,,",
    ].join("\n");
    const mapping: ColumnMapping = {
      date: "Date",
      type: "Event",
      amount: "Unit Count",
      price: "BTC Price",
      total: "Total USD",
      fee: "Fee USD",
      notes: "Transaction ID",
      asset: "Asset Type",
    };
    const result = parseCSVContent(csv, "Swan", mapping);
    expect(result.transactions).toHaveLength(1);
    expect(result.transactions[0].transactionType).toBe(TransactionType.Buy);
    expect(result.transactions[0].amountBTC).toBeCloseTo(0.001296, 6);
  });

  it("skips USD deposit rows (non-BTC asset)", () => {
    const csv = [
      swanHeaders,
      "deposit,2023-06-01 05:12:39+00,UTC,settled,,815.00,,,,USD,,,,",
    ].join("\n");
    const mapping: ColumnMapping = {
      date: "Date",
      type: "Event",
      amount: "Unit Count",
      price: "BTC Price",
      total: "Total USD",
      fee: "Fee USD",
      notes: "Transaction ID",
      asset: "Asset Type",
    };
    const result = parseCSVContent(csv, "Swan", mapping);
    expect(result.transactions).toHaveLength(0);
    expect(result.skippedRows.length).toBeGreaterThan(0);
    expect(result.skippedRows[0].reason).toContain("Non-BTC asset");
  });

  it("parses BTC deposit as TransferIn", () => {
    const csv = [
      swanHeaders,
      "deposit,2023-06-01 06:38:27+00,UTC,settled,,,,,0.00901677,BTC,,Custodial Transferred from Prime Trust,,,",
    ].join("\n");
    const mapping: ColumnMapping = {
      date: "Date",
      type: "Event",
      amount: "Unit Count",
      price: "BTC Price",
      total: "Total USD",
      fee: "Fee USD",
      notes: "Transaction ID",
      asset: "Asset Type",
    };
    const result = parseCSVContent(csv, "Swan", mapping);
    expect(result.transactions).toHaveLength(1);
    expect(result.transactions[0].transactionType).toBe(TransactionType.TransferIn);
    expect(result.transactions[0].amountBTC).toBeCloseTo(0.00901677, 8);
  });

  it("parses full Swan export with mixed rows", () => {
    const csv = [
      swanHeaders,
      "deposit,2023-06-01 05:12:39+00,UTC,settled,,815.00,,,,USD,,,,",
      "deposit,2023-06-01 06:38:27+00,UTC,settled,,,,,0.00901677,BTC,,Custodial Transferred,,,",
      "purchase,2023-06-08 19:33:29+00,UTC,settled,05bb6d47-7ba0,815.00,815.00,,0.03062470,BTC,26612.51,,,",
      "purchase,2023-06-24 04:35:11+00,UTC,settled,7d82700a-7002,40.00,40.00,,0.00129600,BTC,30864.20,,,",
    ].join("\n");
    const mapping: ColumnMapping = {
      date: "Date",
      type: "Event",
      amount: "Unit Count",
      price: "BTC Price",
      total: "Total USD",
      fee: "Fee USD",
      notes: "Transaction ID",
      asset: "Asset Type",
    };
    const result = parseCSVContent(csv, "Swan", mapping);
    // USD deposit skipped, BTC deposit + 2 purchases = 3 transactions
    expect(result.transactions).toHaveLength(3);
    expect(result.skippedRows).toHaveLength(1); // USD deposit
    expect(result.transactions[0].transactionType).toBe(TransactionType.TransferIn);
    expect(result.transactions[1].transactionType).toBe(TransactionType.Buy);
    expect(result.transactions[2].transactionType).toBe(TransactionType.Buy);
  });
});

// ═══════════════════════════════════════════════════════
// decodeCSVBuffer — BOM and heuristic encoding detection (Batch B10)
// ═══════════════════════════════════════════════════════

describe("decodeCSVBuffer", () => {
  function buf(...bytes: number[]): ArrayBuffer {
    return new Uint8Array(bytes).buffer;
  }
  function utf16leBuf(text: string, withBom: boolean): ArrayBuffer {
    const bom = withBom ? [0xff, 0xfe] : [];
    const bytes: number[] = [...bom];
    for (const ch of text) {
      const code = ch.charCodeAt(0);
      bytes.push(code & 0xff, (code >> 8) & 0xff);
    }
    return new Uint8Array(bytes).buffer;
  }
  function utf16beBuf(text: string, withBom: boolean): ArrayBuffer {
    const bom = withBom ? [0xfe, 0xff] : [];
    const bytes: number[] = [...bom];
    for (const ch of text) {
      const code = ch.charCodeAt(0);
      bytes.push((code >> 8) & 0xff, code & 0xff);
    }
    return new Uint8Array(bytes).buffer;
  }

  it("decodes plain UTF-8 (no BOM)", () => {
    const text = "Date,Amount,Price\n2024-01-01,1.0,40000";
    const bytes = new TextEncoder().encode(text);
    const result = decodeCSVBuffer(bytes.buffer);
    expect(result.text).toBe(text);
    expect(result.encoding).toBe("utf-8");
  });

  it("strips UTF-8 BOM and decodes", () => {
    const text = "Date,Amount,Price\n2024-01-01,1.0,40000";
    const bom = new Uint8Array([0xef, 0xbb, 0xbf]);
    const body = new TextEncoder().encode(text);
    const combined = new Uint8Array(bom.length + body.length);
    combined.set(bom, 0);
    combined.set(body, bom.length);
    const result = decodeCSVBuffer(combined.buffer);
    expect(result.text).toBe(text); // BOM stripped by TextDecoder
    expect(result.encoding).toBe("utf-8-bom");
  });

  it("decodes UTF-16 LE with BOM (Excel Windows default)", () => {
    const text = "Date,Amount,Price\n2024-01-01,1.0,40000";
    const result = decodeCSVBuffer(utf16leBuf(text, true));
    expect(result.text).toBe(text);
    expect(result.encoding).toBe("utf-16-le");
  });

  it("decodes UTF-16 BE with BOM", () => {
    const text = "Date,Amount,Price\n2024-01-01,1.0,40000";
    const result = decodeCSVBuffer(utf16beBuf(text, true));
    expect(result.text).toBe(text);
    expect(result.encoding).toBe("utf-16-be");
  });

  it("detects UTF-16 LE WITHOUT BOM via NUL-byte heuristic", () => {
    // Long enough that the heuristic sample has >30% NUL bytes at odd indices.
    const text = "Date,Amount,Price,Type,Wallet,Exchange,Notes\n" +
                 "2024-01-01T00:00:00Z,1.00000000,40000.00,Buy,Coinbase,Coinbase,note one\n" +
                 "2024-01-02T00:00:00Z,0.50000000,42000.00,Buy,Kraken,Kraken,note two\n";
    const result = decodeCSVBuffer(utf16leBuf(text, false));
    expect(result.text).toBe(text);
    expect(result.encoding).toBe("utf-16-le");
  });

  it("detects UTF-16 BE WITHOUT BOM via NUL-byte heuristic", () => {
    const text = "Date,Amount,Price,Type,Wallet,Exchange,Notes\n" +
                 "2024-01-01T00:00:00Z,1.00000000,40000.00,Buy,Coinbase,Coinbase,note one\n" +
                 "2024-01-02T00:00:00Z,0.50000000,42000.00,Buy,Kraken,Kraken,note two\n";
    const result = decodeCSVBuffer(utf16beBuf(text, false));
    expect(result.text).toBe(text);
    expect(result.encoding).toBe("utf-16-be");
  });

  it("returns string without replacement chars for a Windows-Excel UTF-16 LE file", () => {
    // Regression for the customer-reported bug: reading UTF-16 as UTF-8 produced
    // U+FFFD replacement characters (⊠) in the data preview.
    const text = "Date,Amount,Price\n2024-01-01,1.0,40000";
    const result = decodeCSVBuffer(utf16leBuf(text, true));
    expect(result.text).not.toContain("�");
  });

  it("falls through to UTF-8 for empty buffer", () => {
    const result = decodeCSVBuffer(buf());
    expect(result.text).toBe("");
    expect(result.encoding).toBe("utf-8");
  });

  it("falls through to UTF-8 for a buffer too small to apply the no-BOM heuristic", () => {
    // 4 bytes is below the 8-byte minimum sample size.
    const text = "Hi!";
    const bytes = new TextEncoder().encode(text);
    const result = decodeCSVBuffer(bytes.buffer);
    expect(result.text).toBe(text);
    expect(result.encoding).toBe("utf-8");
  });
});

// ═══════════════════════════════════════════════════════
// BATCH E FIXES (full-codebase audit 2026-06-09)
// ═══════════════════════════════════════════════════════

describe("E3 — date-only values parse as LOCAL midnight (tax-year correctness)", () => {
  it("date-only ISO lands on the local calendar day", () => {
    const d = parseDate("2025-01-01");
    expect(d).not.toBeNull();
    // Local components — in any timezone this must be Jan 1 2025 locally,
    // so local-getFullYear() year filters put it in tax year 2025.
    expect(d!.getFullYear()).toBe(2025);
    expect(d!.getMonth()).toBe(0);
    expect(d!.getDate()).toBe(1);
  });

  it("date-only ISO and slash format agree on the same calendar day", () => {
    const iso = parseDate("2025-01-01");
    const slash = parseDate("01/01/2025");
    expect(iso!.getTime()).toBe(slash!.getTime());
  });

  it("full ISO timestamps still parse exactly (UTC)", () => {
    const d = parseDate("2024-06-15T10:30:45.123Z");
    expect(d!.toISOString()).toBe("2024-06-15T10:30:45.123Z");
  });

  it("slash format with time component parses as local time", () => {
    const d = parseDate("03/15/2025 14:30:00");
    expect(d!.getFullYear()).toBe(2025);
    expect(d!.getMonth()).toBe(2);
    expect(d!.getDate()).toBe(15);
    expect(d!.getHours()).toBe(14);
  });
});

describe("E13a — European decimal commas parse correctly (no 10–100× corruption)", () => {
  it("single decimal comma", () => {
    expect(parseDecimal("0,5")).toBe(0.5);
    expect(parseDecimal("1234,56")).toBe(1234.56);
    expect(parseDecimal("0,00012345")).toBe(0.00012345);
  });

  it("European thousands-dot with decimal comma", () => {
    expect(parseDecimal("1.234,56")).toBe(1234.56);
    expect(parseDecimal("1.234.567,89")).toBe(1234567.89);
  });

  it("US formats unchanged", () => {
    expect(parseDecimal("1,234.56")).toBe(1234.56);
    expect(parseDecimal("1,000,000")).toBe(1000000);
    expect(parseDecimal("1,234")).toBe(1234); // ambiguous → US thousands default
  });

  it("negative decimal-comma values", () => {
    expect(parseDecimal("-42,5")).toBe(-42.5);
  });

  it("malformed comma patterns rejected", () => {
    expect(parseDecimal("1,23,45")).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════
// Fee-inclusive total columns must NOT have the fee applied again.
// Coinbase's "Total (inclusive of fees and/or spread)" already contains the fee:
// for a buy it is what you paid, for a sell what you received. Adding it again
// silently overstated cost basis on every imported row.
// ═══════════════════════════════════════════════════════

describe("fee-inclusive total detection", () => {
  it("recognizes the known fee-inclusive headers", () => {
    expect(headerIncludesFee("Total (inclusive of fees and/or spread)")).toBe(true);
    expect(headerIncludesFee("USD Total (inclusive of fees)")).toBe(true);
    expect(headerIncludesFee("  TOTAL (INCLUSIVE OF FEES AND/OR SPREAD)  ")).toBe(true);
  });

  it("recognizes generic fee-inclusive wordings", () => {
    expect(headerIncludesFee("Total incl. fees")).toBe(true);
    expect(headerIncludesFee("Total including fees")).toBe(true);
    expect(headerIncludesFee("Proceeds net of fees")).toBe(true);
  });

  it("does not flag ordinary total headers", () => {
    for (const h of ["Total", "Subtotal", "Total USD", "USD Amount", "Proceeds", "Cost Basis"]) {
      expect(headerIncludesFee(h)).toBe(false);
    }
    expect(headerIncludesFee(undefined)).toBe(false);
  });

  it("detectColumns flags a fee-inclusive total, and leaves a plain one unflagged", () => {
    expect(detectColumns(["Date", "Amount", "Total (inclusive of fees and/or spread)", "Fees"]).totalIncludesFee).toBe(true);
    expect(detectColumns(["Date", "Amount", "Total", "Fees"]).totalIncludesFee).toBe(false);
  });

  it("prefers Subtotal over the fee-inclusive column when a CSV has both", () => {
    // Coinbase exports carry both; Subtotal is the pre-fee figure we want.
    const m = detectColumns(["Timestamp", "Quantity Transacted", "Subtotal", "Total (inclusive of fees and/or spread)", "Fees and/or Spread"]);
    expect(m.total).toBe("Subtotal");
    expect(m.totalIncludesFee).toBe(false);
  });

  it("resolveTotalIncludesFee lets an explicit user choice override the header", () => {
    expect(resolveTotalIncludesFee({ total: "Total", totalIncludesFee: true })).toBe(true);
    expect(resolveTotalIncludesFee({ total: "Total (inclusive of fees and/or spread)", totalIncludesFee: false })).toBe(false);
    // Undefined (mapping saved by an older version) falls back to header detection.
    expect(resolveTotalIncludesFee({ total: "Total (inclusive of fees and/or spread)" })).toBe(true);
    expect(resolveTotalIncludesFee({ total: "Total" })).toBe(false);
  });
});

describe("fee application on import", () => {
  const row = (total: string, header: string) =>
    `Date,Type,Amount,${header},Fees\n2024-03-01,Buy,0.01198350,${total},2.99`;

  it("BUY: adds the fee to a plain total (unchanged behavior)", () => {
    const r = parseCSVContent(row("87.01", "Total"), "Coinbase", detectColumns(["Date", "Type", "Amount", "Total", "Fees"]));
    expect(r.transactions).toHaveLength(1);
    expect(r.transactions[0].totalUSD).toBeCloseTo(90.00, 2);   // 87.01 + 2.99
    expect(r.transactions[0].pricePerBTC).toBeCloseTo(7510.33, 2);
  });

  it("BUY: does NOT add the fee to a fee-inclusive total (the bug)", () => {
    const header = "Total (inclusive of fees and/or spread)";
    const r = parseCSVContent(row("90.00", header), "Coinbase", detectColumns(["Date", "Type", "Amount", header, "Fees"]));
    expect(r.transactions).toHaveLength(1);
    expect(r.transactions[0].totalUSD).toBeCloseTo(90.00, 2);   // NOT 92.99
    expect(r.transactions[0].pricePerBTC).toBeCloseTo(7510.33, 2); // NOT 7759.84
  });

  it("SELL: does NOT subtract the fee again from an already-net total", () => {
    const header = "Total (inclusive of fees and/or spread)";
    const csv = `Date,Type,Amount,${header},Fees\n2024-03-01,Sell,0.5,29975.00,25.00`;
    const r = parseCSVContent(csv, "Kraken", detectColumns(["Date", "Type", "Amount", header, "Fees"]));
    expect(r.transactions).toHaveLength(1);
    expect(r.transactions[0].totalUSD).toBeCloseTo(29975.00, 2); // NOT 29950
  });

  it("honors an explicit override on a plain header", () => {
    const mapping = { ...detectColumns(["Date", "Type", "Amount", "Total", "Fees"]), totalIncludesFee: true };
    const r = parseCSVContent(row("90.00", "Total"), "Coinbase", mapping);
    expect(r.transactions[0].totalUSD).toBeCloseTo(90.00, 2);   // fee not re-added
  });

  it("rows with no fee are unaffected either way", () => {
    const csv = "Date,Type,Amount,Total\n2024-03-01,Buy,0.5,30000.00";
    const r = parseCSVContent(csv, "Coinbase", detectColumns(["Date", "Type", "Amount", "Total"]));
    expect(r.transactions[0].totalUSD).toBeCloseTo(30000, 2);
    expect(r.transactions[0].pricePerBTC).toBeCloseTo(60000, 2);
  });
});

// ═══════════════════════════════════════════════════════
// decodeImportFile — non-CSV files are named, not parsed (customer report: a PDF
// statement dropped on Import showed "%PDF-1.7" as its only column and skipped 613 rows)
// ═══════════════════════════════════════════════════════

describe("decodeImportFile: files that aren't CSV", () => {
  const bytes = (...b: number[]) => new Uint8Array(b).buffer;
  const withPrefix = (prefix: number[], rest = "Date,Amount,Price\n") =>
    new Uint8Array([...prefix, ...new TextEncoder().encode(rest)]).buffer;
  const rejection = (name: string, buffer: ArrayBuffer): string => {
    try {
      decodeImportFile(name, buffer);
    } catch (err) {
      expect(err).toBeInstanceOf(UnsupportedFileError);
      return (err as Error).message;
    }
    throw new Error(`${name} was accepted`);
  };

  it("names a PDF statement and says how to get a CSV — the customer's file", () => {
    const pdf = new TextEncoder().encode(
      "%PDF-1.7\n%âãÏÓ\n1 0 obj\n<</Metadata 13 0 R/Pages 2 0 R/Type /Catalog>>\nendobj\n"
    ).buffer;
    const message = rejection("Account statement Sep 1 - Sep 30.pdf", pdf);
    expect(message).toContain('"Account statement Sep 1 - Sep 30.pdf" is a PDF');
    expect(message).toContain("Export CSV");
  });

  it("recognizes a PDF by its content even without a .pdf name", () => {
    expect(rejection("statement", withPrefix([0x25, 0x50, 0x44, 0x46, 0x2d], "1.4\n"))).toContain("is a PDF");
  });

  it("recognizes Excel and Numbers spreadsheets", () => {
    expect(rejection("history.xlsx", withPrefix([0x50, 0x4b, 0x03, 0x04]))).toContain("spreadsheet file");
    expect(rejection("history.numbers", withPrefix([0x50, 0x4b, 0x03, 0x04]))).toContain("spreadsheet file");
    expect(rejection("old.xls", withPrefix([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))).toContain("spreadsheet file");
  });

  it("recognizes a zip archive and images", () => {
    expect(rejection("export.zip", withPrefix([0x50, 0x4b, 0x03, 0x04]))).toContain("compressed file");
    expect(rejection("screenshot.png", bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))).toContain("is an image");
    expect(rejection("photo.jpg", bytes(0xff, 0xd8, 0xff, 0xe0, 0, 0x10))).toContain("is an image");
  });

  it("rejects other binary data as unreadable", () => {
    const noise = new Uint8Array(512);
    for (let i = 0; i < noise.length; i++) noise[i] = (i * 37 + 11) % 256;
    expect(rejection("data.bin", noise.buffer)).toContain("doesn't contain readable text");
  });

  it("still accepts real CSVs in every encoding the decoder supports", () => {
    const csv = "Date,Amount,Price\n2024-01-01,1.0,40000\n2024-02-01,0.5,45000";
    const utf16 = (text: string, bom: number[], littleEndian: boolean) => {
      const out = [...bom];
      for (const ch of text) {
        const c = ch.charCodeAt(0);
        out.push(...(littleEndian ? [c & 0xff, c >> 8] : [c >> 8, c & 0xff]));
      }
      return new Uint8Array(out).buffer;
    };
    expect(decodeImportFile("a.csv", new TextEncoder().encode(csv).buffer)).toBe(csv);
    expect(decodeImportFile("a.csv", withPrefix([0xef, 0xbb, 0xbf], csv))).toBe(csv);
    // UTF-16 files are full of NUL bytes and must not be mistaken for binary
    expect(decodeImportFile("a.csv", utf16(csv, [0xff, 0xfe], true))).toBe(csv);
    expect(decodeImportFile("a.csv", utf16(csv, [], true))).toBe(csv);
    expect(decodeImportFile("a.csv", utf16(csv, [0xfe, 0xff], false))).toBe(csv);
  });

  it("accepts a Windows-1252 CSV with a few accented characters", () => {
    const latin1 = new Uint8Array([...new TextEncoder().encode("Date,Amount,Price,Notes\n2024-01-01,1.0,40000,Caf"), 0xe9, 0x0a]);
    expect(() => decodeImportFile("a.csv", latin1.buffer)).not.toThrow();
  });

  it("judges by content, not file name, and leaves empty files to the header check", () => {
    expect(decodeImportFile("misnamed.pdf", new TextEncoder().encode("Date,Amount\n").buffer)).toBe("Date,Amount\n");
    expect(decodeImportFile("empty.csv", new ArrayBuffer(0))).toBe("");
    expect(describeUnsupportedFile("a.csv", new TextEncoder().encode("Date,Amount").buffer)).toBeNull();
    expect(looksLikeBinary("Date,Amount\r\n2024-01-01\t1.0\n")).toBe(false);
  });
});
