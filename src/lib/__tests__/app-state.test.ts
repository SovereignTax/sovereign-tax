import { describe, it, expect } from "vitest";
import { isMaterialChange, effectiveWalletChanged, buyEditBreaksLots, restoredCarryforward } from "../app-state";
import { createTransaction, Transaction, SaleRecord } from "../models";
import { TransactionType, AccountingMethod } from "../types";

// ═══════════════════════════════════════════════════════
// HELPER
// ═══════════════════════════════════════════════════════

function makeSell(overrides?: Partial<Parameters<typeof createTransaction>[0]>) {
  return createTransaction({
    date: new Date("2024-06-15T12:00:00").toISOString(),
    transactionType: TransactionType.Sell,
    amountBTC: 0.5,
    pricePerBTC: 60000,
    totalUSD: 30000,
    exchange: "Coinbase",
    wallet: "Coinbase",
    notes: "",
    ...overrides,
  });
}

// ═══════════════════════════════════════════════════════
// isMaterialChange — material field detection
// ═══════════════════════════════════════════════════════

describe("isMaterialChange", () => {
  // ── Non-material edits (should NOT trigger) ──

  it("returns false for notes-only edit", () => {
    const txn = makeSell();
    expect(isMaterialChange(txn, { notes: "updated note" })).toBe(false);
  });

  it("returns false for exchange-only edit", () => {
    const txn = makeSell();
    expect(isMaterialChange(txn, { exchange: "Kraken" })).toBe(false);
  });

  it("returns false for empty updates object", () => {
    const txn = makeSell();
    expect(isMaterialChange(txn, {})).toBe(false);
  });

  it("returns false when amount is unchanged (same value)", () => {
    const txn = makeSell({ amountBTC: 0.5 });
    expect(isMaterialChange(txn, { amountBTC: 0.5 })).toBe(false);
  });

  it("returns false when price is unchanged (same value)", () => {
    const txn = makeSell({ pricePerBTC: 60000 });
    expect(isMaterialChange(txn, { pricePerBTC: 60000 })).toBe(false);
  });

  it("returns false when wallet is unchanged (same value)", () => {
    const txn = makeSell({ wallet: "Coinbase" });
    expect(isMaterialChange(txn, { wallet: "Coinbase" })).toBe(false);
  });

  // ── Material edits (SHOULD trigger) ──

  it("detects amountBTC change", () => {
    const txn = makeSell({ amountBTC: 0.5 });
    expect(isMaterialChange(txn, { amountBTC: 0.6 })).toBe(true);
  });

  it("detects date change", () => {
    const txn = makeSell();
    expect(isMaterialChange(txn, { date: new Date("2024-07-01T12:00:00").toISOString() })).toBe(true);
  });

  it("detects pricePerBTC change", () => {
    const txn = makeSell({ pricePerBTC: 60000 });
    expect(isMaterialChange(txn, { pricePerBTC: 60001 })).toBe(true);
  });

  it("detects totalUSD change", () => {
    const txn = makeSell({ totalUSD: 30000 });
    expect(isMaterialChange(txn, { totalUSD: 30001 })).toBe(true);
  });

  it("detects wallet change", () => {
    const txn = makeSell({ wallet: "Coinbase" });
    expect(isMaterialChange(txn, { wallet: "Ledger" })).toBe(true);
  });

  it("detects transactionType change", () => {
    const txn = makeSell();
    expect(isMaterialChange(txn, { transactionType: TransactionType.Donation })).toBe(true);
  });

  // ── IEEE 754 edge cases (the whole reason this function exists) ──

  it("detects 1-satoshi BTC change (IEEE 754 boundary)", () => {
    // 0.01026254 - 0.01026253 = 9.99999994e-9 in float, below 1e-8
    // Integer comparison: Math.round(0.01026254 * 1e8) = 1026254, Math.round(0.01026253 * 1e8) = 1026253
    const txn = makeSell({ amountBTC: 0.01026254 });
    expect(isMaterialChange(txn, { amountBTC: 0.01026253 })).toBe(true);
  });

  it("detects 1-satoshi change on small amounts", () => {
    const txn = makeSell({ amountBTC: 0.00000002 });
    expect(isMaterialChange(txn, { amountBTC: 0.00000001 })).toBe(true);
  });

  it("detects 1-cent USD change", () => {
    const txn = makeSell({ pricePerBTC: 60000.01 });
    expect(isMaterialChange(txn, { pricePerBTC: 60000.02 })).toBe(true);
  });

  it("detects 1-cent totalUSD change", () => {
    const txn = makeSell({ totalUSD: 30000.50 });
    expect(isMaterialChange(txn, { totalUSD: 30000.51 })).toBe(true);
  });

  // ── Float round-trip drift (should NOT trigger) ──

  it("tolerates BTC float round-trip drift (toFixed(8) → Number)", () => {
    // Simulate: user edits notes, edit modal sends amountBTC through toFixed(8) → Number()
    const original = 0.12345678;
    const roundTripped = Number(original.toFixed(8));
    const txn = makeSell({ amountBTC: original });
    expect(isMaterialChange(txn, { amountBTC: roundTripped })).toBe(false);
  });

  it("tolerates USD float round-trip drift (toFixed(2) → Number)", () => {
    const original = 59999.99;
    const roundTripped = Number(original.toFixed(2));
    const txn = makeSell({ pricePerBTC: original });
    expect(isMaterialChange(txn, { pricePerBTC: roundTripped })).toBe(false);
  });

  it("tolerates totalUSD float round-trip drift", () => {
    const original = 29876.54;
    const roundTripped = Number(original.toFixed(2));
    const txn = makeSell({ totalUSD: original });
    expect(isMaterialChange(txn, { totalUSD: roundTripped })).toBe(false);
  });

  // ── Mixed updates ──

  it("returns false when only non-material fields are in a mixed update", () => {
    const txn = makeSell();
    expect(isMaterialChange(txn, { notes: "new note", exchange: "Kraken" })).toBe(false);
  });

  it("returns true when material field is mixed with non-material", () => {
    const txn = makeSell({ amountBTC: 0.5 });
    expect(isMaterialChange(txn, { notes: "new note", amountBTC: 0.6 })).toBe(true);
  });

  // ── sourceWallet (TransferIn lot re-tagging) ──

  it("detects sourceWallet change", () => {
    const txn = makeSell();
    (txn as any).sourceWallet = "Coinbase";
    expect(isMaterialChange(txn, { sourceWallet: "Kraken" } as any)).toBe(true);
  });

  it("returns false when sourceWallet is unchanged", () => {
    const txn = makeSell();
    (txn as any).sourceWallet = "Coinbase";
    expect(isMaterialChange(txn, { sourceWallet: "Coinbase" } as any)).toBe(false);
  });

  it("detects sourceWallet added (undefined → value)", () => {
    const txn = makeSell();
    expect(isMaterialChange(txn, { sourceWallet: "Coinbase" } as any)).toBe(true);
  });

  it("detects sourceWallet cleared (value → undefined)", () => {
    const txn = makeSell();
    (txn as any).sourceWallet = "Coinbase";
    expect(isMaterialChange(txn, { sourceWallet: undefined } as any)).toBe(true);
  });

  it("returns false when sourceWallet cleared but was already undefined", () => {
    const txn = makeSell();
    // sourceWallet is already undefined, clearing to undefined is no-op
    expect(isMaterialChange(txn, { sourceWallet: undefined } as any)).toBe(false);
  });

  // ── Wallet normalization (case + whitespace) ──

  it("returns false when wallet differs only in case", () => {
    const txn = makeSell({ wallet: "Coinbase" });
    expect(isMaterialChange(txn, { wallet: "coinbase" })).toBe(false);
  });

  it("returns false when wallet differs only in whitespace", () => {
    const txn = makeSell({ wallet: "Coinbase" });
    expect(isMaterialChange(txn, { wallet: "  Coinbase  " })).toBe(false);
  });

  it("returns false when sourceWallet differs only in case", () => {
    const txn = makeSell();
    (txn as any).sourceWallet = "Ledger Nano";
    expect(isMaterialChange(txn, { sourceWallet: "ledger nano" } as any)).toBe(false);
  });

  it("returns true when wallet has a real change despite case difference", () => {
    const txn = makeSell({ wallet: "Coinbase" });
    expect(isMaterialChange(txn, { wallet: "Kraken" })).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════
// findStaleDownstreamRecords — REMOVED in v1.4.7
// TransferIn edits no longer proactively delete downstream Specific ID elections.
// The engine's extractLotSelections() safety net handles stale elections at calc time:
// missing lots → returns null → FIFO fallback with user-facing warning.
// processSale() honors Specific ID selections from the FULL lot pool — cross-wallet
// lots are used with walletMismatch tagging for warnings, never silently dropped.
// ═══════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════
// Buy edit/delete → Specific ID election invalidation
// Tests the filtering logic used by deleteTransaction and updateTransaction
// ═══════════════════════════════════════════════════════

describe("Buy delete cascades to Specific ID elections", () => {
  function makeBuy(overrides?: Partial<Parameters<typeof createTransaction>[0]>) {
    return createTransaction({
      date: new Date("2024-01-15T12:00:00").toISOString(),
      transactionType: TransactionType.Buy,
      amountBTC: 1.0,
      pricePerBTC: 30000,
      totalUSD: 30000,
      exchange: "Coinbase",
      wallet: "Coinbase",
      notes: "",
      ...overrides,
    });
  }

  function makeSaleRecordWithLot(buyId: string, overrides?: Partial<SaleRecord>): SaleRecord {
    return {
      id: crypto.randomUUID(),
      saleDate: new Date("2024-06-15T12:00:00").toISOString(),
      amountSold: 0.5,
      salePricePerBTC: 50000,
      totalProceeds: 25000,
      costBasis: 15000,
      gainLoss: 10000,
      lotDetails: [{
        id: crypto.randomUUID(),
        lotId: buyId,
        purchaseDate: "2024-01-15T12:00:00.000Z",
        amountBTC: 0.5,
        costBasisPerBTC: 30000,
        totalCost: 15000,
        daysHeld: 152,
        exchange: "Coinbase",
        isLongTerm: false,
      }],
      holdingPeriodDays: 152,
      isLongTerm: false,
      isMixedTerm: false,
      method: AccountingMethod.SpecificID,
      sourceTransactionId: crypto.randomUUID(),
      ...overrides,
    };
  }

  // Simulates the filtering logic from deleteTransaction's Buy/TransferIn cascade block
  function simulateDeleteCascade(deletedId: string, deletedType: string, allSales: SaleRecord[]): SaleRecord[] {
    if (deletedType !== TransactionType.Buy && deletedType !== TransactionType.TransferIn) return allSales;
    const xferSuffix = "-xfer-" + deletedId.slice(0, 8);
    const isStaleRef = (lotId: string) =>
      deletedType === TransactionType.Buy
        ? lotId === deletedId || lotId.startsWith(deletedId + "-xfer-")
        : lotId.includes(xferSuffix);
    const staleSaleIds = allSales
      .filter((s) => s.method === AccountingMethod.SpecificID && s.lotDetails.some((d) => d.lotId && isStaleRef(d.lotId)))
      .map((s) => s.id);
    if (staleSaleIds.length === 0) return allSales;
    const staleSet = new Set(staleSaleIds);
    return allSales.filter((s) => !staleSet.has(s.id));
  }

  it("removes Specific ID elections referencing deleted Buy", () => {
    const b1 = makeBuy();
    const record = makeSaleRecordWithLot(b1.id);
    const remaining = simulateDeleteCascade(b1.id, TransactionType.Buy, [record]);
    expect(remaining).toHaveLength(0);
  });

  it("removes ALL elections referencing the same deleted Buy", () => {
    const b1 = makeBuy();
    const r1 = makeSaleRecordWithLot(b1.id);
    const r2 = makeSaleRecordWithLot(b1.id);
    const remaining = simulateDeleteCascade(b1.id, TransactionType.Buy, [r1, r2]);
    expect(remaining).toHaveLength(0);
  });

  it("only removes elections referencing the deleted Buy, leaves others intact", () => {
    const b1 = makeBuy();
    const b2 = makeBuy({ date: new Date("2024-02-01T12:00:00").toISOString() });
    const r1 = makeSaleRecordWithLot(b1.id);
    const r2 = makeSaleRecordWithLot(b2.id);
    const remaining = simulateDeleteCascade(b1.id, TransactionType.Buy, [r1, r2]);
    expect(remaining).toHaveLength(1);
    expect(remaining[0].id).toBe(r2.id);
  });

  it("does NOT remove FIFO sale records when Buy is deleted", () => {
    const b1 = makeBuy();
    const fifoRecord = makeSaleRecordWithLot(b1.id, { method: AccountingMethod.FIFO });
    const remaining = simulateDeleteCascade(b1.id, TransactionType.Buy, [fifoRecord]);
    expect(remaining).toHaveLength(1);
  });

  it("does NOT cascade for Sell deletions (only Buy/TransferIn)", () => {
    const b1 = makeBuy();
    const record = makeSaleRecordWithLot(b1.id);
    const remaining = simulateDeleteCascade(b1.id, TransactionType.Sell, [record]);
    expect(remaining).toHaveLength(1);
  });

  it("cascades for TransferIn deletions (direct split lot)", () => {
    const ti = createTransaction({
      date: new Date("2024-01-15T12:00:00").toISOString(),
      transactionType: TransactionType.TransferIn,
      amountBTC: 1.0,
      pricePerBTC: 0,
      totalUSD: 0,
      exchange: "Ledger",
      wallet: "Ledger",
      notes: "",
    });
    // Split lots created by a transfer have IDs like: buyId-xfer-transferId[:8]
    const splitLotId = "someBuyId-xfer-" + ti.id.slice(0, 8);
    const record = makeSaleRecordWithLot(splitLotId);
    const remaining = simulateDeleteCascade(ti.id, TransactionType.TransferIn, [record]);
    expect(remaining).toHaveLength(0);
  });

  it("Buy deletion cascades to elections referencing split lots (buyId-xfer-...)", () => {
    const b1 = makeBuy();
    const splitLotId = b1.id + "-xfer-" + crypto.randomUUID().slice(0, 8);
    const record = makeSaleRecordWithLot(splitLotId);
    const remaining = simulateDeleteCascade(b1.id, TransactionType.Buy, [record]);
    expect(remaining).toHaveLength(0);
  });

  it("TransferIn deletion cascades to elections referencing descendant split lots (multi-hop)", () => {
    // Simulate: Buy → Transfer t1 (creates buyId-xfer-t1[:8]) → Transfer t2 (creates buyId-xfer-t1[:8]-xfer-t2[:8])
    // Deleting t1 should invalidate a sale that references the descendant lot
    const t1 = createTransaction({
      date: new Date("2024-02-01T12:00:00").toISOString(),
      transactionType: TransactionType.TransferIn,
      amountBTC: 0.5,
      pricePerBTC: 0,
      totalUSD: 0,
      exchange: "Ledger",
      wallet: "Ledger",
      notes: "",
    });
    const t2 = createTransaction({
      date: new Date("2024-03-01T12:00:00").toISOString(),
      transactionType: TransactionType.TransferIn,
      amountBTC: 0.5,
      pricePerBTC: 0,
      totalUSD: 0,
      exchange: "Kraken",
      wallet: "Kraken",
      notes: "",
    });
    // Descendant lot ID: buyId-xfer-t1[:8]-xfer-t2[:8]
    const descendantLotId = "someBuyId-xfer-" + t1.id.slice(0, 8) + "-xfer-" + t2.id.slice(0, 8);
    const record = makeSaleRecordWithLot(descendantLotId);
    const remaining = simulateDeleteCascade(t1.id, TransactionType.TransferIn, [record]);
    expect(remaining).toHaveLength(0);
  });
});

describe("Buy edit invalidates Specific ID elections", () => {
  function makeBuy(overrides?: Partial<Parameters<typeof createTransaction>[0]>) {
    return createTransaction({
      date: new Date("2024-01-15T12:00:00").toISOString(),
      transactionType: TransactionType.Buy,
      amountBTC: 1.0,
      pricePerBTC: 30000,
      totalUSD: 30000,
      exchange: "Coinbase",
      wallet: "Coinbase",
      notes: "",
      ...overrides,
    });
  }

  function makeSaleRecordWithLot(buyId: string, overrides?: Partial<SaleRecord>): SaleRecord {
    return {
      id: crypto.randomUUID(),
      saleDate: new Date("2024-06-15T12:00:00").toISOString(),
      amountSold: 0.5,
      salePricePerBTC: 50000,
      totalProceeds: 25000,
      costBasis: 15000,
      gainLoss: 10000,
      lotDetails: [{
        id: crypto.randomUUID(),
        lotId: buyId,
        purchaseDate: "2024-01-15T12:00:00.000Z",
        amountBTC: 0.5,
        costBasisPerBTC: 30000,
        totalCost: 15000,
        daysHeld: 152,
        exchange: "Coinbase",
        isLongTerm: false,
      }],
      holdingPeriodDays: 152,
      isLongTerm: false,
      isMixedTerm: false,
      method: AccountingMethod.SpecificID,
      sourceTransactionId: crypto.randomUUID(),
      ...overrides,
    };
  }

  // Simulates the Buy edit invalidation logic from updateTransaction
  function simulateBuyEditInvalidation(
    original: ReturnType<typeof createTransaction>,
    updates: Partial<Omit<ReturnType<typeof createTransaction>, "id">>,
    allSales: SaleRecord[]
  ): SaleRecord[] {
    // Uses the SAME predicate updateTransaction() uses, so these tests can't drift from it.
    if (!buyEditBreaksLots(original, updates)) return allSales;
    const staleSaleIds = allSales
      .filter((s) => s.method === AccountingMethod.SpecificID && s.lotDetails.some((d) => d.lotId === original.id))
      .map((s) => s.id);
    if (staleSaleIds.length === 0) return allSales;
    const staleSet = new Set(staleSaleIds);
    return allSales.filter((s) => !staleSet.has(s.id));
  }

  // ── Invalidating changes ──

  it("invalidates elections when Buy amount is decreased", () => {
    const b1 = makeBuy({ amountBTC: 1.0 });
    const record = makeSaleRecordWithLot(b1.id);
    const remaining = simulateBuyEditInvalidation(b1, { amountBTC: 0.8 }, [record]);
    expect(remaining).toHaveLength(0);
  });

  it("invalidates elections when Buy wallet changes", () => {
    const b1 = makeBuy({ wallet: "Coinbase" });
    const record = makeSaleRecordWithLot(b1.id);
    const remaining = simulateBuyEditInvalidation(b1, { wallet: "Ledger" }, [record]);
    expect(remaining).toHaveLength(0);
  });

  it("invalidates elections when Buy type changes away from Buy", () => {
    const b1 = makeBuy();
    const record = makeSaleRecordWithLot(b1.id);
    const remaining = simulateBuyEditInvalidation(b1, { transactionType: TransactionType.TransferIn }, [record]);
    expect(remaining).toHaveLength(0);
  });

  // ── Non-invalidating changes ──

  it("does NOT invalidate when Buy price changes", () => {
    const b1 = makeBuy({ pricePerBTC: 30000 });
    const record = makeSaleRecordWithLot(b1.id);
    const remaining = simulateBuyEditInvalidation(b1, { pricePerBTC: 31000 }, [record]);
    expect(remaining).toHaveLength(1);
  });

  it("does NOT invalidate when Buy date changes", () => {
    const b1 = makeBuy();
    const record = makeSaleRecordWithLot(b1.id);
    const remaining = simulateBuyEditInvalidation(b1, { date: new Date("2024-01-20T12:00:00").toISOString() }, [record]);
    expect(remaining).toHaveLength(1);
  });

  it("does NOT invalidate when Buy notes change", () => {
    const b1 = makeBuy();
    const record = makeSaleRecordWithLot(b1.id);
    const remaining = simulateBuyEditInvalidation(b1, { notes: "updated note" } as any, [record]);
    expect(remaining).toHaveLength(1);
  });

  it("does NOT invalidate when Buy amount INCREASES", () => {
    const b1 = makeBuy({ amountBTC: 1.0 });
    const record = makeSaleRecordWithLot(b1.id);
    const remaining = simulateBuyEditInvalidation(b1, { amountBTC: 1.5 }, [record]);
    expect(remaining).toHaveLength(1);
  });

  it("does NOT invalidate when Buy exchange changes (non-material for lots)", () => {
    const b1 = makeBuy({ exchange: "Coinbase" });
    const record = makeSaleRecordWithLot(b1.id);
    const remaining = simulateBuyEditInvalidation(b1, { exchange: "Kraken" } as any, [record]);
    expect(remaining).toHaveLength(1);
  });

  // ── Selective invalidation ──

  it("only invalidates elections referencing the edited Buy", () => {
    const b1 = makeBuy();
    const b2 = makeBuy({ date: new Date("2024-02-01T12:00:00").toISOString() });
    const r1 = makeSaleRecordWithLot(b1.id);
    const r2 = makeSaleRecordWithLot(b2.id);
    const remaining = simulateBuyEditInvalidation(b1, { amountBTC: 0.5 }, [r1, r2]);
    expect(remaining).toHaveLength(1);
    expect(remaining[0].id).toBe(r2.id);
  });

  it("invalidates ALL elections referencing the same edited Buy", () => {
    const b1 = makeBuy();
    const r1 = makeSaleRecordWithLot(b1.id);
    const r2 = makeSaleRecordWithLot(b1.id);
    const remaining = simulateBuyEditInvalidation(b1, { wallet: "Ledger" }, [r1, r2]);
    expect(remaining).toHaveLength(0);
  });
});

// ═══════════════════════════════════════════════════════
// Effective wallet (wallet || exchange) — regression for exchange edits
// on transactions with no Wallet set. The engine keys lots and sales by
// wallet || exchange, so an Exchange edit there moves the transaction.
// ═══════════════════════════════════════════════════════

function makeBuyTxn(overrides?: Partial<Parameters<typeof createTransaction>[0]>) {
  return createTransaction({
    date: new Date("2024-01-10T12:00:00").toISOString(),
    transactionType: TransactionType.Buy,
    amountBTC: 1,
    pricePerBTC: 40000,
    totalUSD: 40000,
    exchange: "Coinbase",
    notes: "",
    ...overrides,
  });
}

describe("effectiveWalletChanged", () => {
  it("is true for an exchange edit when no wallet is set", () => {
    const txn = makeBuyTxn({ wallet: undefined });
    expect(effectiveWalletChanged(txn, { exchange: "Kraken" })).toBe(true);
  });

  it("is false for an exchange edit when a wallet is set (wallet wins)", () => {
    const txn = makeBuyTxn({ wallet: "Coinbase" });
    expect(effectiveWalletChanged(txn, { exchange: "Kraken" })).toBe(false);
  });

  it("ignores case and whitespace", () => {
    const txn = makeBuyTxn({ wallet: undefined, exchange: "Coinbase" });
    expect(effectiveWalletChanged(txn, { exchange: "  coinbase " })).toBe(false);
  });

  it("is true when the wallet is cleared and the exchange differs", () => {
    const txn = makeBuyTxn({ wallet: "Ledger", exchange: "Coinbase" });
    expect(effectiveWalletChanged(txn, { wallet: undefined })).toBe(true);
  });

  it("is false when the edit touches neither wallet nor exchange", () => {
    const txn = makeBuyTxn({ wallet: undefined });
    expect(effectiveWalletChanged(txn, { notes: "x", pricePerBTC: 41000 })).toBe(false);
  });
});

describe("isMaterialChange — effective wallet", () => {
  it("treats an exchange edit as material when the sell has no wallet", () => {
    const txn = makeSell({ wallet: undefined });
    expect(isMaterialChange(txn, { exchange: "Kraken" })).toBe(true);
  });
});

describe("buyEditBreaksLots", () => {
  it("breaks lots on an exchange edit when no wallet is set", () => {
    expect(buyEditBreaksLots(makeBuyTxn({ wallet: undefined }), { exchange: "Kraken" })).toBe(true);
  });

  it("does not break lots on an exchange edit when a wallet is set", () => {
    expect(buyEditBreaksLots(makeBuyTxn({ wallet: "Coinbase" }), { exchange: "Kraken" })).toBe(false);
  });

  it("breaks lots when the amount decreases, not when it increases", () => {
    const txn = makeBuyTxn({ wallet: "Coinbase" });
    expect(buyEditBreaksLots(txn, { amountBTC: 0.5 })).toBe(true);
    expect(buyEditBreaksLots(txn, { amountBTC: 2 })).toBe(false);
  });

  it("breaks lots when the type changes away from Buy", () => {
    expect(buyEditBreaksLots(makeBuyTxn({ wallet: "Coinbase" }), { transactionType: TransactionType.Sell })).toBe(true);
  });

  it("does not break lots on price, date or notes edits", () => {
    const txn = makeBuyTxn({ wallet: "Coinbase" });
    expect(buyEditBreaksLots(txn, { pricePerBTC: 1, totalUSD: 1, notes: "n", date: new Date("2024-02-01").toISOString() })).toBe(false);
  });

  it("is false for non-Buy transactions", () => {
    expect(buyEditBreaksLots(makeSell({ wallet: undefined }), { exchange: "Kraken" })).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════
// Backup restore — carryforward is dataset-coupled
// ═══════════════════════════════════════════════════════

describe("restoredCarryforward", () => {
  it("uses the ST/LT fields when present", () => {
    expect(restoredCarryforward({ priorCarryforwardST: -1000, priorCarryforwardLT: -2000 })).toEqual({ st: -1000, lt: -2000 });
  });

  it("defaults the missing half to 0 when only one of ST/LT is present", () => {
    expect(restoredCarryforward({ priorCarryforwardLT: -2000 })).toEqual({ st: 0, lt: -2000 });
  });

  it("migrates the legacy single field to ST", () => {
    expect(restoredCarryforward({ priorCarryforward: -3000 })).toEqual({ st: -3000, lt: 0 });
  });

  it("resets to 0 when the backup has no carryforward at all", () => {
    // Regression: the pre-restore session's carryforward used to survive the restore.
    expect(restoredCarryforward({})).toEqual({ st: 0, lt: 0 });
  });
});
