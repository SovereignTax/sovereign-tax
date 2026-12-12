import { TransactionType, AccountingMethod, IncomeType } from "./types";

export interface Transaction {
  id: string;
  date: string; // ISO 8601 string
  transactionType: TransactionType;
  amountBTC: number;
  pricePerBTC: number;
  totalUSD: number;
  fee?: number; // Exchange fee in USD
  exchange: string;
  wallet?: string; // Wallet/account for per-wallet cost basis tracking
  sourceWallet?: string; // For TransferIn: which wallet/exchange the lots came from (user-assigned)
  transferLotSelections?: LotSelection[]; // For TransferIn: user-chosen lots to re-tag (Specific ID for transfers)
  incomeType?: IncomeType; // For mining, rewards — classified as ordinary income
  notes: string;
}

export interface Lot {
  id: string;
  purchaseDate: string;
  amountBTC: number;
  pricePerBTC: number;
  totalCost: number; // Includes fee (cost basis = amount*price + fee)
  fee?: number; // Exchange fee in USD
  remainingBTC: number;
  exchange: string;
  wallet?: string; // Wallet/account for per-wallet cost basis tracking
  transferred?: boolean; // true once re-tagged by a TransferIn — no longer "covered" by the acquiring broker (Form 8949 box G/J vs H/K)
}

/** Lot selection for Specific Identification method */
export interface LotSelection {
  lotId: string;
  amountBTC: number;
}

export interface LotDetail {
  id: string;
  lotId?: string; // Source lot ID (= Buy transaction ID) for Specific ID matching across calculate() runs
  purchaseDate: string;
  amountBTC: number;
  costBasisPerBTC: number;
  totalCost: number;
  daysHeld: number;
  exchange: string;
  wallet?: string;
  isLongTerm: boolean;
  transferred?: boolean; // Copied from Lot.transferred — lot moved wallets before this disposition
}

export interface SaleRecord {
  id: string;
  saleDate: string;
  amountSold: number;
  salePricePerBTC: number;
  totalProceeds: number; // Net of sale fee (proceeds = amount*price - fee)
  costBasis: number;
  gainLoss: number;
  fee?: number; // Sale fee in USD
  lotDetails: LotDetail[];
  holdingPeriodDays: number;
  isLongTerm: boolean;
  isMixedTerm: boolean; // true when sale spans both short-term and long-term lots
  method: AccountingMethod;
  isDonation?: boolean; // true for charitable donations — excluded from Form 8949
  donationFmvPerBTC?: number; // Original FMV per BTC from the donation transaction
  donationFmvTotal?: number; // Original total FMV (amount × FMV) from the donation transaction
  sourceTransactionId?: string; // Links to originating Sell/Donation transaction for unique keying
  walletMismatch?: boolean; // true when sale used lots from a different wallet (global fallback)
  wallet?: string; // Wallet/account the disposition was made from (txn.wallet || txn.exchange)
}

export interface EngineWarning {
  message: string;
  /** ISO date of the transaction that generated this warning (for year-scoping). */
  txnDate?: string;
}

export interface CalculationResult {
  lots: Lot[];
  sales: SaleRecord[];
  warnings: EngineWarning[];
  /** Transaction IDs whose Specific ID elections were rejected at calc time (fell back to FIFO). */
  fallbackTxnIds: string[];
}

export interface ImportRecord {
  fileHash: string;
  fileName: string;
  importDate: string;
  transactionCount: number;
}

export interface ColumnMapping {
  date?: string;
  type?: string;
  amount?: string;
  price?: string;
  total?: string;
  fee?: string;
  wallet?: string;
  exchange?: string;
  notes?: string;
  asset?: string;
  receivedQuantity?: string;
  receivedCurrency?: string;
  sentQuantity?: string;
  sentCurrency?: string;
  defaultType?: TransactionType;
  /** True when the mapped Total column ALREADY includes fees (e.g. Coinbase's
   *  "Total (inclusive of fees and/or spread)"). The importer must then NOT
   *  apply the fee again — doing so double-counts it, overstating cost basis
   *  on buys and understating proceeds on sells. Auto-detected from the header
   *  by detectColumns(); the user can override it in the mapping editor.
   *  Undefined on mappings saved by older versions — resolveTotalIncludesFee()
   *  falls back to header detection in that case. */
  totalIncludesFee?: boolean;
}

export interface Preferences {
  selectedYear: number;
  selectedMethod: AccountingMethod;
  appearanceMode?: string | null; // "light", "dark", or null (system)
  privacyBlur?: boolean;
  selectedWallet?: string | null; // null = all wallets
  livePriceEnabled?: boolean; // true = fetch from CoinGecko, false = fully offline
  priorCarryforward?: number; // LEGACY — single combined carryforward (migrated to ST on first load)
  priorCarryforwardST?: number; // Prior-year short-term capital loss carryforward (negative, USD)
  priorCarryforwardLT?: number; // Prior-year long-term capital loss carryforward (negative, USD)
  txnSortField?: string; // Transaction sort column (default: "date")
  txnSortAsc?: boolean; // Transaction sort direction (default: true = ascending)
  reconciliationDecisions?: Record<string, "approved" | "rejected">; // Persisted decisions on auto-matched transfer pairs (keyed by "outId|inId"): "approved" confirms a flagged pair, "rejected" = user unmatched it
  manualTransferMatches?: Array<{ outId: string; inId: string }>; // Persisted user-confirmed manual transfer pairs
  autoMatchTransfers?: boolean; // Reconciliation: pair transfers automatically (default true). false = manual matching only
  walletReporting?: Record<string, WalletReporting>; // Form 8949 box classification, keyed by normalized wallet (trim + lowercase)
}

/**
 * How a wallet's dispositions are reported to the IRS — drives the Form 8949 digital-asset box.
 * kind "exchange" = a broker that issues Form 1099-DA; "self-custody" = no 1099-DA (box I/L).
 * basisReported (exchange only, default "covered"): which sales the 1099-DA shows basis for —
 * "covered" = only units bought on/after 2026-01-01 in that account that never left it.
 */
export interface WalletReporting {
  kind: "exchange" | "self-custody";
  basisReported?: "covered" | "all" | "none";
}

export function createTransaction(params: Omit<Transaction, "id">): Transaction {
  return {
    id: crypto.randomUUID(),
    ...params,
    amountBTC: Math.abs(params.amountBTC),
    totalUSD: Math.abs(params.totalUSD),
  };
}

export function createLot(params: Omit<Lot, "id" | "remainingBTC"> & { id?: string; remainingBTC?: number }): Lot {
  return {
    id: params.id ?? crypto.randomUUID(),
    ...params,
    remainingBTC: params.remainingBTC ?? params.amountBTC,
  };
}

export function isDualColumn(mapping: ColumnMapping): boolean {
  return !!(
    mapping.receivedQuantity &&
    mapping.receivedCurrency &&
    mapping.sentQuantity &&
    mapping.sentCurrency
  );
}

export function requiredFieldsMissing(mapping: ColumnMapping): string[] {
  const missing: string[] = [];
  if (!mapping.date) missing.push("date");
  if (!isDualColumn(mapping)) {
    if (!mapping.amount) missing.push("amount");
    if (!mapping.price && !mapping.total) missing.push("price or total");
  }
  return missing;
}

/**
 * Columns selected for more than one field that each need a column of their own —
 * one column can't hold both the date and the amount. Labels match the mapping editor.
 * A customer's PDF statement offered a single "column" ("%PDF-1.7"); picking it for
 * every field passed the required-fields check, and all 613 rows then failed.
 * Notes, wallet, exchange and currency columns may repeat another column, so they
 * aren't checked.
 */
export function sharedColumnConflicts(mapping: ColumnMapping): { column: string; fields: string[] }[] {
  const fields: [keyof ColumnMapping, string][] = isDualColumn(mapping)
    ? [["date", "Date"], ["type", "Type"], ["receivedQuantity", "Recv Qty"], ["sentQuantity", "Sent Qty"], ["fee", "Fee"]]
    : [["date", "Date"], ["type", "Type"], ["amount", "Amount"], ["price", "Price"], ["total", "Total"], ["fee", "Fee"]];
  const byColumn = new Map<string, string[]>();
  for (const [key, label] of fields) {
    const column = mapping[key];
    if (typeof column !== "string" || !column) continue;
    byColumn.set(column, [...(byColumn.get(column) ?? []), label]);
  }
  return [...byColumn]
    .filter(([, labels]) => labels.length > 1)
    .map(([column, labels]) => ({ column, fields: labels }));
}

export function isMappingValid(mapping: ColumnMapping): boolean {
  return requiredFieldsMissing(mapping).length === 0 && sharedColumnConflicts(mapping).length === 0;
}

export function warningFieldsMissing(mapping: ColumnMapping): string[] {
  const warnings: string[] = [];
  if (!isDualColumn(mapping) && !mapping.price && !mapping.total) {
    warnings.push("price or total");
  }
  return warnings;
}
