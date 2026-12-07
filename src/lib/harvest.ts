/**
 * Tax-loss harvesting savings estimate.
 *
 * Harvested losses are only worth the top capital-gains rate when they offset
 * gains. Past that, net capital losses reduce ordinary income by at most
 * $3,000 a year ($1,500 married filing separately) and the rest carries forward.
 * This module compares estimated tax before and after a harvest using the same
 * Schedule D netting as carryforward.ts, so the savings figure never counts
 * losses the return can't use this year.
 *
 * Rates are federal maximums, so the result is an UPPER BOUND.
 */

import { computeCarryforward, CarryforwardResult } from "./carryforward";
import { Lot, SaleRecord } from "./models";

/** Federal max ordinary rate — applies to net short-term gains and the $3,000 deduction. */
export const ST_MAX_RATE = 0.37;
/** Federal max long-term rate: 20% + 3.8% NIIT. */
export const LT_MAX_RATE = 0.238;

export interface HarvestEstimateInput {
  /** This year's realized short-term gain/loss (all wallets, excluding donations). */
  realizedST: number;
  /** This year's realized long-term gain/loss (all wallets, excluding donations). */
  realizedLT: number;
  /** Prior-year ST carryforward (negative or 0), as stored in Preferences. */
  priorCarryforwardST?: number;
  /** Prior-year LT carryforward (negative or 0), as stored in Preferences. */
  priorCarryforwardLT?: number;
  /** Short-term losses being harvested (negative or 0). */
  harvestST: number;
  /** Long-term losses being harvested (negative or 0). */
  harvestLT: number;
  /** Annual deduction limit; default $3,000. */
  limit?: number;
}

export interface HarvestEstimate {
  /** Estimated federal tax reduction for this tax year (>= 0, upper bound). */
  currentYearSavings: number;
  /** Additional loss carried to future years because of the harvest (<= 0). */
  addedCarryforward: number;
  before: CarryforwardResult;
  after: CarryforwardResult;
}

/**
 * Estimated federal tax attributable to capital gains/losses for one year,
 * at max rates. Negative when a net loss deduction reduces ordinary income.
 */
export function estimateCapitalTax(cf: CarryforwardResult): number {
  if (cf.netGainLoss < 0) {
    // deductibleLoss is negative (capped at -limit)
    return cf.deductibleLoss * ST_MAX_RATE;
  }
  const st = cf.shortTermGL;
  const lt = cf.longTermGL;
  if (st >= 0 && lt >= 0) return st * ST_MAX_RATE + lt * LT_MAX_RATE;
  // One side is a loss: it offsets the other side, and the remainder keeps the
  // character of the side that was a gain.
  if (st < 0) return (st + lt) * LT_MAX_RATE;
  return (st + lt) * ST_MAX_RATE;
}

/**
 * The tax year a harvest falls in: the year the losing lots would be sold — today's
 * local calendar year — never the Tax Year chosen elsewhere in the app. Netting a
 * harvest against another year's gains estimates savings on a return it can't affect.
 */
export function harvestTaxYear(now: Date = new Date()): number {
  return now.getFullYear();
}

/**
 * Realized short-term and long-term gain/loss for one tax year (all wallets — gains
 * and losses net on the whole return). Split per lot so mixed-term sales count
 * correctly. Donations are excluded: they realize no gain or loss.
 */
export function realizedGainLossForYear(sales: SaleRecord[], year: number): { st: number; lt: number } {
  let st = 0;
  let lt = 0;
  for (const s of sales) {
    if (s.isDonation || new Date(s.saleDate).getFullYear() !== year) continue;
    for (const d of s.lotDetails) {
      const gl = d.amountBTC * s.salePricePerBTC - d.totalCost;
      if (d.isLongTerm) lt += gl; else st += gl;
    }
  }
  return { st, lt };
}

/** Distinct wallets (normalized) the given lots sit in. A single harvest sale must
 *  come from one wallet under the 2025+ per-wallet rules. */
export function walletsOfLots(lots: Pick<Lot, "wallet" | "exchange">[]): string[] {
  return Array.from(new Set(lots.map((l) => (l.wallet || l.exchange || "").trim().toLowerCase())));
}

export function estimateHarvestSavings(input: HarvestEstimateInput): HarvestEstimate {
  const priorST = input.priorCarryforwardST ?? 0;
  const priorLT = input.priorCarryforwardLT ?? 0;
  const limit = input.limit ?? 3000;
  const harvestST = Math.min(input.harvestST, 0);
  const harvestLT = Math.min(input.harvestLT, 0);

  const before = computeCarryforward(input.realizedST, input.realizedLT, priorST, priorLT, limit);
  const after = computeCarryforward(input.realizedST + harvestST, input.realizedLT + harvestLT, priorST, priorLT, limit);

  const currentYearSavings = Math.max(0, estimateCapitalTax(before) - estimateCapitalTax(after));
  const addedCarryforward = Math.min(0, after.carryforwardAmount - before.carryforwardAmount);

  return { currentYearSavings, addedCarryforward, before, after };
}
