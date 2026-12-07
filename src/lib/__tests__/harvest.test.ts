import { describe, it, expect } from "vitest";
import {
  estimateHarvestSavings, estimateCapitalTax, ST_MAX_RATE, LT_MAX_RATE,
  harvestTaxYear, realizedGainLossForYear, walletsOfLots,
} from "../harvest";
import { SaleRecord, LotDetail } from "../models";
import { AccountingMethod } from "../types";
import { computeCarryforward } from "../carryforward";

describe("estimateHarvestSavings", () => {
  it("caps savings at the $3,000 deduction when there are no gains", () => {
    const r = estimateHarvestSavings({ realizedST: 0, realizedLT: 0, harvestST: -40000, harvestLT: 0 });
    expect(r.currentYearSavings).toBeCloseTo(3000 * ST_MAX_RATE, 2);
    expect(r.addedCarryforward).toBeCloseTo(-37000, 2);
  });

  it("values losses at the gain rate when they fully offset gains", () => {
    const r = estimateHarvestSavings({ realizedST: 0, realizedLT: 10000, harvestST: 0, harvestLT: -4000 });
    expect(r.currentYearSavings).toBeCloseTo(4000 * LT_MAX_RATE, 2);
    expect(r.addedCarryforward).toBe(0);
  });

  it("short-term harvest against short-term gains saves at the ordinary rate", () => {
    const r = estimateHarvestSavings({ realizedST: 5000, realizedLT: 0, harvestST: -5000, harvestLT: 0 });
    expect(r.currentYearSavings).toBeCloseTo(5000 * ST_MAX_RATE, 2);
  });

  it("offsets gains first, then takes the $3,000 deduction, then carries forward", () => {
    // $10k LT gain, $20k ST harvest: 10k offsets the gain, 3k deducted, 7k carried
    const r = estimateHarvestSavings({ realizedST: 0, realizedLT: 10000, harvestST: -20000, harvestLT: 0 });
    expect(r.currentYearSavings).toBeCloseTo(10000 * LT_MAX_RATE + 3000 * ST_MAX_RATE, 2);
    expect(r.addedCarryforward).toBeCloseTo(-7000, 2);
  });

  it("is zero when prior carryforward already uses the full deduction", () => {
    const r = estimateHarvestSavings({
      realizedST: 0, realizedLT: 0, priorCarryforwardST: -10000, harvestST: -5000, harvestLT: 0,
    });
    expect(r.currentYearSavings).toBe(0);
    expect(r.addedCarryforward).toBeCloseTo(-5000, 2);
  });

  it("counts prior carryforward against gains before the harvest", () => {
    // $8k gain, $6k prior carryforward → only $2k gain left to offset
    const r = estimateHarvestSavings({
      realizedST: 8000, realizedLT: 0, priorCarryforwardST: -6000, harvestST: -5000, harvestLT: 0,
    });
    expect(r.currentYearSavings).toBeCloseTo(2000 * ST_MAX_RATE + 3000 * ST_MAX_RATE, 2);
  });

  it("is zero with nothing harvested", () => {
    const r = estimateHarvestSavings({ realizedST: 12000, realizedLT: 3000, harvestST: 0, harvestLT: 0 });
    expect(r.currentYearSavings).toBe(0);
    expect(r.addedCarryforward).toBe(0);
  });

  it("ignores positive harvest inputs (only losses are harvested)", () => {
    const r = estimateHarvestSavings({ realizedST: 0, realizedLT: 0, harvestST: 500, harvestLT: 500 });
    expect(r.currentYearSavings).toBe(0);
  });

  it("respects a custom limit (married filing separately)", () => {
    const r = estimateHarvestSavings({ realizedST: 0, realizedLT: 0, harvestST: -10000, harvestLT: 0, limit: 1500 });
    expect(r.currentYearSavings).toBeCloseTo(1500 * ST_MAX_RATE, 2);
  });
});

describe("estimateCapitalTax", () => {
  it("taxes ST gain at the ST rate after a LT loss offsets part of it", () => {
    expect(estimateCapitalTax(computeCarryforward(10000, -4000))).toBeCloseTo(6000 * ST_MAX_RATE, 2);
  });
  it("taxes LT gain at the LT rate after a ST loss offsets part of it", () => {
    expect(estimateCapitalTax(computeCarryforward(-4000, 10000))).toBeCloseTo(6000 * LT_MAX_RATE, 2);
  });
  it("is negative for a net loss, limited to the deduction", () => {
    expect(estimateCapitalTax(computeCarryforward(-50000, 0))).toBeCloseTo(-3000 * ST_MAX_RATE, 2);
  });
});

// ═══════════════════════════════════════════════════════
// Harvest year — regression: the estimate used the Tax Year picked elsewhere
// in the app, so in tax season (last year selected) it netted today's harvest
// against the wrong return.
// ═══════════════════════════════════════════════════════

function detail(amountBTC: number, totalCost: number, isLongTerm: boolean): LotDetail {
  return {
    id: crypto.randomUUID(), lotId: crypto.randomUUID(), purchaseDate: "2020-01-01T12:00:00.000Z",
    amountBTC, costBasisPerBTC: totalCost / amountBTC, totalCost, daysHeld: 400, exchange: "Coinbase", isLongTerm,
  };
}

function sale(saleDate: string, salePricePerBTC: number, lotDetails: LotDetail[], isDonation = false): SaleRecord {
  const amountSold = lotDetails.reduce((a, d) => a + d.amountBTC, 0);
  const costBasis = lotDetails.reduce((a, d) => a + d.totalCost, 0);
  const totalProceeds = isDonation ? 0 : amountSold * salePricePerBTC;
  return {
    id: crypto.randomUUID(), saleDate, amountSold, salePricePerBTC: isDonation ? 0 : salePricePerBTC,
    totalProceeds, costBasis, gainLoss: isDonation ? 0 : totalProceeds - costBasis, lotDetails,
    holdingPeriodDays: 400, isLongTerm: false, isMixedTerm: false, method: AccountingMethod.FIFO,
    isDonation: isDonation || undefined,
  };
}

describe("harvestTaxYear", () => {
  it("is the current local calendar year, regardless of any selected tax year", () => {
    expect(harvestTaxYear(new Date(2027, 1, 15))).toBe(2027);
    expect(harvestTaxYear(new Date(2026, 11, 31, 23, 59))).toBe(2026);
  });
});

describe("realizedGainLossForYear", () => {
  const sales = [
    sale("2026-03-01T18:00:00.000Z", 60000, [detail(0.5, 10000, true), detail(0.1, 7000, false)]), // LT +20k, ST -1k
    sale("2025-06-01T18:00:00.000Z", 60000, [detail(1, 10000, true)]),                              // other year
    sale("2026-05-01T18:00:00.000Z", 60000, [detail(1, 10000, true)], true),                        // donation
  ];

  it("splits a mixed-term sale per lot and keeps only the requested year", () => {
    const r = realizedGainLossForYear(sales, 2026);
    expect(r.lt).toBeCloseTo(20000, 2);
    expect(r.st).toBeCloseTo(-1000, 2);
  });

  it("excludes donations", () => {
    const r = realizedGainLossForYear([sales[2]], 2026);
    expect(r).toEqual({ st: 0, lt: 0 });
  });

  it("does not count other years", () => {
    expect(realizedGainLossForYear(sales, 2025).lt).toBeCloseTo(50000, 2);
    expect(realizedGainLossForYear(sales, 2027)).toEqual({ st: 0, lt: 0 });
  });
});

describe("walletsOfLots", () => {
  it("counts wallets case- and whitespace-insensitively, falling back to exchange", () => {
    expect(walletsOfLots([
      { wallet: "Coinbase", exchange: "Coinbase" },
      { wallet: " coinbase ", exchange: "x" },
      { wallet: undefined, exchange: "Coinbase" },
    ])).toHaveLength(1);
  });

  it("flags a selection spanning two wallets (one sale must come from one wallet)", () => {
    expect(walletsOfLots([
      { wallet: "Coinbase", exchange: "Coinbase" },
      { wallet: "Ledger", exchange: "Ledger" },
    ])).toHaveLength(2);
  });
});
