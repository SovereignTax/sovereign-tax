import { useMemo, useState } from "react";
import { useAppState } from "../lib/app-state";
import { calculate, daysBetween, simulateSale, isMoreThanOneYear, LotSelection } from "../lib/cost-basis";
import { formatUSD, formatBTC, formatDate } from "../lib/utils";
import { AccountingMethod } from "../lib/types";
import { SaleRecord } from "../lib/models";
import { HelpPanel } from "./HelpPanel";
import { estimateHarvestSavings } from "../lib/harvest";

export function TaxLossHarvestingView() {
  const { allTransactions, selectedYear, setSelectedYear, availableYears, priceState, fetchPrice, recordedSales, availableWallets, priorCarryforwardST, priorCarryforwardLT } = useAppState();
  const [harvestResult, setHarvestResult] = useState<SaleRecord | null>(null);
  const [selectedWallet, setSelectedWallet] = useState("");
  // Lots the user unticked. Tracking exclusions (not inclusions) keeps newly
  // losing lots selected by default.
  const [excludedLotIds, setExcludedLotIds] = useState<Set<string>>(new Set());

  const result = useMemo(() => calculate(allTransactions, AccountingMethod.FIFO, recordedSales), [allTransactions, recordedSales]);
  const currentPrice = priceState.currentPrice;

  const lotsWithGL = useMemo(() => {
    if (!currentPrice) return [];
    return result.lots
      .filter((l) => {
        if (l.remainingBTC <= 0) return false;
        // Per-wallet filter (IRS Treasury Reg. §1.1012-1(j))
        if (selectedWallet) {
          const lotWallet = (l.wallet || l.exchange || "").trim().toLowerCase();
          if (lotWallet !== selectedWallet.trim().toLowerCase()) return false;
        }
        return true;
      })
      .map((lot) => {
        const currentValue = lot.remainingBTC * currentPrice;
        const costBasisPerBTC = lot.totalCost / lot.amountBTC; // Fee-inclusive cost basis
        const costBasis = lot.remainingBTC * costBasisPerBTC;
        const unrealizedGL = currentValue - costBasis;
        const now = new Date().toISOString();
        const daysHeld = daysBetween(lot.purchaseDate, now);
        return { ...lot, currentValue, costBasis, unrealizedGL, daysHeld, isLongTerm: isMoreThanOneYear(lot.purchaseDate, now) };
      })
      .sort((a, b) => a.unrealizedGL - b.unrealizedGL); // Biggest losses first
  }, [result.lots, currentPrice, selectedWallet]);

  const losingLots = lotsWithGL.filter((l) => l.unrealizedGL < 0);
  const selectedLots = losingLots.filter((l) => !excludedLotIds.has(l.id));
  const allSelected = losingLots.length > 0 && selectedLots.length === losingLots.length;
  const totalHarvestable = selectedLots.reduce((a, l) => a + l.unrealizedGL, 0);
  const totalHarvestBTC = selectedLots.reduce((a, l) => a + l.remainingBTC, 0);

  const toggleLot = (id: string) => {
    setExcludedLotIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
    setHarvestResult(null);
  };
  const toggleAll = () => {
    setExcludedLotIds(allSelected ? new Set(losingLots.map((l) => l.id)) : new Set());
    setHarvestResult(null);
  };

  // Split selected losses by term: they net against gains of each character differently.
  const stHarvestable = selectedLots.filter((l) => !l.isLongTerm).reduce((a, l) => a + l.unrealizedGL, 0);
  const ltHarvestable = selectedLots.filter((l) => l.isLongTerm).reduce((a, l) => a + l.unrealizedGL, 0);

  // This year's realized gain/loss across ALL wallets, split ST/LT from lot details
  // (handles mixed-term sales). Capital gains and losses net on the whole return
  // (Schedule D), so the savings estimate must use the full-year figure. The
  // per-wallet rule (Treas. Reg. §1.1012-1(j)) governs which lots a sale may use,
  // which is why the lot list and simulation stay wallet-scoped.
  // Donations are excluded: they realize no gain or loss.
  const salesThisYear = result.sales.filter((s) => !s.isDonation && new Date(s.saleDate).getFullYear() === selectedYear);
  const realizedST = salesThisYear.reduce((a, s) => a + s.lotDetails.filter((d) => !d.isLongTerm).reduce((sum, d) => sum + (d.amountBTC * s.salePricePerBTC - d.totalCost), 0), 0);
  const realizedLT = salesThisYear.reduce((a, s) => a + s.lotDetails.filter((d) => d.isLongTerm).reduce((sum, d) => sum + (d.amountBTC * s.salePricePerBTC - d.totalCost), 0), 0);
  const realizedGains = realizedST + realizedLT;
  const netAfterHarvest = realizedGains + totalHarvestable;

  // Upper-bound estimate (federal max rates) that only counts losses the return
  // can use this year: offsets against gains, then the $3,000 deduction.
  const estimate = estimateHarvestSavings({
    realizedST,
    realizedLT,
    priorCarryforwardST,
    priorCarryforwardLT,
    harvestST: stHarvestable,
    harvestLT: ltHarvestable,
  });

  const simulateHarvest = () => {
    if (!currentPrice || totalHarvestBTC <= 0) return;
    // Build lot selections from the identified losing lots so the simulation
    // sells exactly those lots, not FIFO across all lots (which would sell profitable lots first)
    const lotSelections: LotSelection[] = selectedLots.map((l) => ({ lotId: l.id, amountBTC: l.remainingBTC }));
    const wallet = selectedWallet || undefined;
    const sim = simulateSale(totalHarvestBTC, currentPrice, result.lots, AccountingMethod.SpecificID, lotSelections, wallet);
    if (sim) setHarvestResult(sim);
  };

  if (!currentPrice) {
    return (
      <div className="p-8 flex flex-col items-center justify-center h-full">
        <div className="text-5xl mb-4 opacity-50">🌾</div>
        <h2 className="text-xl text-gray-500 mb-2">Price data needed</h2>
        <p className="text-gray-400 mb-4">Live BTC price is required for tax-loss harvesting analysis</p>
        <button className="btn-primary" onClick={fetchPrice}>Fetch Price</button>
      </div>
    );
  }

  return (
    <div className="p-8 max-w-5xl">
      <h1 className="text-3xl font-bold mb-1">Tax-Loss Harvesting</h1>
      <HelpPanel subtitle="Identify lots trading below cost basis that could be sold to offset realized gains this year." />

      <div className="flex items-center gap-3 mb-6">
        <span className="text-gray-500">Tax Year:</span>
        <select className="select" value={selectedYear} onChange={(e) => setSelectedYear(Number(e.target.value))}>
          {availableYears.map((y) => <option key={y} value={y}>{y}</option>)}
        </select>
        {availableWallets.length > 1 && (
          <>
            <span className="text-gray-500 ml-4">Wallet:</span>
            <select className="select" value={selectedWallet} onChange={(e) => { setSelectedWallet(e.target.value); setExcludedLotIds(new Set()); setHarvestResult(null); }}>
              <option value="">All Wallets</option>
              {availableWallets.map((w) => <option key={w} value={w}>{w}</option>)}
            </select>
          </>
        )}
      </div>

      {availableWallets.length > 1 && !selectedWallet && (
        <div className="bg-yellow-50 dark:bg-yellow-900/20 text-yellow-700 dark:text-yellow-400 text-xs p-3 rounded-lg mb-6 flex items-start gap-2">
          <span>&#9888;&#65039;</span>
          <span>IRS per-wallet rules (Treasury Reg. §1.1012-1(j), effective 2025) require that sales come from lots in the same wallet. Select a specific wallet above to see per-wallet harvest opportunities. Actual sales must be recorded per-wallet.</span>
        </div>
      )}

      {/* Summary Cards */}
      <div className="grid grid-cols-4 gap-4 mb-6">
        <div className="card">
          <div className="text-xs text-gray-500 mb-1">Harvestable Losses</div>
          <div className="text-xl font-semibold tabular-nums text-red-500">{formatUSD(totalHarvestable)}</div>
          <div className="text-xs text-gray-400">{selectedLots.length} of {losingLots.length} lots selected</div>
        </div>
        <div className="card">
          <div className="text-xs text-gray-500 mb-1">{selectedYear} Realized Gains (all wallets)</div>
          <div className={`text-xl font-semibold tabular-nums ${realizedGains >= 0 ? "text-green-600" : "text-red-500"}`}>{formatUSD(realizedGains)}</div>
        </div>
        <div className="card">
          <div className="text-xs text-gray-500 mb-1">Net After Harvesting</div>
          <div className={`text-xl font-semibold tabular-nums ${netAfterHarvest >= 0 ? "text-green-600" : "text-red-500"}`}>{formatUSD(netAfterHarvest)}</div>
        </div>
        <div className="card" title="Upper-bound estimate for this tax year using federal maximum rates: 37% for short-term gains and ordinary income, 23.8% for long-term gains (20% + 3.8% NIIT). Harvested losses first offset this year's gains (after any prior-year carryforward); beyond that, at most $3,000 of net loss reduces ordinary income ($1,500 if married filing separately) and the rest carries forward. Your actual rate may be lower.">
          <div className="text-xs text-gray-500 mb-1">Est. Tax Savings This Year</div>
          <div className="text-xl font-semibold tabular-nums text-green-600">
            {formatUSD(estimate.currentYearSavings)}
          </div>
          <div className="text-xs text-gray-400">
            {estimate.addedCarryforward < 0
              ? <>+ {formatUSD(Math.abs(estimate.addedCarryforward))} carried forward</>
              : "upper bound, federal max rates"}
          </div>
        </div>
      </div>
      <p className="text-xs text-gray-500 -mt-3 mb-6">
        Savings are an estimate using the top federal rates (37% short-term, 23.8% long-term). Your tax rate is likely
        lower, so your actual savings may be lower too. State taxes are not included. Consult a tax professional before
        selling.
      </p>

      {losingLots.length === 0 ? (
        <div className="card text-center py-8">
          <div className="text-3xl mb-2">🎉</div>
          <p className="text-gray-500">All your lots are in profit! No tax-loss harvesting opportunities.</p>
        </div>
      ) : (
        <>
          {/* Lots Table */}
          <div className="card mb-6">
            <h3 className="font-semibold mb-3">Lots with Unrealized Losses ({losingLots.length})</h3>
            <div className="grid grid-cols-[2rem_repeat(7,minmax(0,1fr))] gap-2 text-xs font-semibold text-gray-500 pb-2 border-b border-gray-200 dark:border-gray-700">
              <div>
                <input type="checkbox" checked={allSelected} onChange={toggleAll} aria-label="Select all lots" />
              </div>
              <div>Date</div>
              <div>Wallet</div>
              <div className="text-right">BTC</div>
              <div className="text-right">Cost Basis</div>
              <div className="text-right">Current Value</div>
              <div className="text-right">Unrealized Loss</div>
              <div>Term</div>
            </div>
            {losingLots.map((lot) => (
              <div key={lot.id} className={`grid grid-cols-[2rem_repeat(7,minmax(0,1fr))] gap-2 py-2 text-sm border-b border-gray-100 dark:border-gray-800 ${excludedLotIds.has(lot.id) ? "opacity-50" : ""}`}>
                <div>
                  <input type="checkbox" checked={!excludedLotIds.has(lot.id)} onChange={() => toggleLot(lot.id)} aria-label={`Include lot from ${formatDate(lot.purchaseDate)}`} />
                </div>
                <div>{formatDate(lot.purchaseDate)}</div>
                <div className="text-xs text-gray-500 truncate" title={lot.wallet || lot.exchange}>{lot.wallet || lot.exchange}</div>
                <div className="text-right tabular-nums">{formatBTC(lot.remainingBTC)}</div>
                <div className="text-right tabular-nums">{formatUSD(lot.costBasis)}</div>
                <div className="text-right tabular-nums">{formatUSD(lot.currentValue)}</div>
                <div className="text-right tabular-nums text-red-500">{formatUSD(lot.unrealizedGL)}</div>
                <div>
                  <span className={`badge ${lot.isLongTerm ? "badge-green" : "badge-orange"} text-xs`}>
                    {lot.isLongTerm ? "Long" : "Short"}
                  </span>
                </div>
              </div>
            ))}
          </div>

          <div className="flex gap-3 mb-6">
            <button className="btn-secondary" onClick={simulateHarvest} disabled={selectedLots.length === 0}>
              📈 Simulate Harvest ({formatBTC(totalHarvestBTC)} BTC)
            </button>
          </div>

          {harvestResult && (
            <div className="card mb-6">
              <h3 className="font-semibold mb-3">Harvest Simulation Result</h3>
              <div className="grid grid-cols-3 gap-4">
                <div><span className="text-xs text-gray-500">Proceeds:</span> <span className="tabular-nums">{formatUSD(harvestResult.totalProceeds)}</span></div>
                <div><span className="text-xs text-gray-500">Cost Basis:</span> <span className="tabular-nums">{formatUSD(harvestResult.costBasis)}</span></div>
                <div><span className="text-xs text-gray-500">Realized Loss:</span> <span className="tabular-nums text-red-500">{formatUSD(harvestResult.gainLoss)}</span></div>
              </div>
            </div>
          )}

          {/* Note */}
          <div className="bg-yellow-50 dark:bg-yellow-900/20 p-4 rounded-lg flex items-start gap-3">
            <span className="text-xl">💡</span>
            <div className="text-sm">
              <strong>Note:</strong> The IRS wash-sale rule does not currently apply to cryptocurrency.
              However, proposed legislation may change this. Consult a tax professional for guidance.
            </div>
          </div>
        </>
      )}
    </div>
  );
}
