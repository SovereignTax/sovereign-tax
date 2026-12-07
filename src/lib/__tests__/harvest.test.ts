import { describe, it, expect } from "vitest";
import { estimateHarvestSavings, estimateCapitalTax, ST_MAX_RATE, LT_MAX_RATE } from "../harvest";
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
