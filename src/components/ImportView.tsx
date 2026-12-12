import { useState, useCallback, DragEvent } from "react";
import { useAppState } from "../lib/app-state";
import { readHeaders, detectColumns, parseCSVContent, parseCSVLine, computeHash, decodeImportFile, UnsupportedFileError } from "../lib/csv-import";
import { ColumnMapping, isMappingValid, requiredFieldsMissing, sharedColumnConflicts, isDualColumn } from "../lib/models";
import { TransactionType, TransactionTypeDisplayNames } from "../lib/types";
import { saveTextFile } from "../lib/file-save";
import { confirmDialog } from "../lib/dialog";
import { partitionLooseDuplicates } from "../lib/utils";
import { Transaction } from "../lib/models";
import { HelpPanel } from "./HelpPanel";

type ImportStatus = { type: "success"; count: number; skipped: number; duplicates: number; nonBtcSkipped: number } | { type: "error"; message: string };

export function ImportView() {
  const state = useAppState();
  const [isDragOver, setIsDragOver] = useState(false);
  const [exchangeName, setExchangeName] = useState("");
  const [importStatus, setImportStatus] = useState<ImportStatus | null>(null);
  const [detectedHeaders, setDetectedHeaders] = useState<string[]>([]);
  const [mapping, setMapping] = useState<ColumnMapping>({});
  const [showMapping, setShowMapping] = useState(false);
  const [pendingContent, setPendingContent] = useState<string | null>(null);
  const [pendingFileName, setPendingFileName] = useState<string | null>(null);
  const [defaultType, setDefaultType] = useState<TransactionType>(TransactionType.Buy);
  const [dupeWarning, setDupeWarning] = useState<{
    total: number; matchCount: number;
    allTxns: Transaction[]; nonMatching: Transaction[];
    skippedRows: number;
  } | null>(null);
  // Clear All is as destructive as Settings → Clear All Data, so it requires the
  // same typed-DELETE confirmation (window.confirm is also a no-op on macOS).
  const [showClearConfirm, setShowClearConfirm] = useState(false);
  const [clearConfirmText, setClearConfirmText] = useState("");
  const [isClearing, setIsClearing] = useState(false);
  const [clearError, setClearError] = useState<string | null>(null);

  const processFile = useCallback(async (content: string, fileName: string) => {
    setPendingContent(content);
    setPendingFileName(fileName);
    setDupeWarning(null); // stale warning would reference the previous file's parse

    // Check for duplicate import
    const hash = await computeHash(content);
    const existing = state.checkImportHistory(hash);
    if (existing) {
      const proceed = await confirmDialog(
        `This file (${existing.fileName}) was previously imported on ${new Date(existing.importDate).toLocaleString()} with ${existing.transactionCount} transactions.\n\nDuplicate transactions will be automatically skipped. Import anyway?`
      );
      if (!proceed) {
        setPendingContent(null);
        setPendingFileName(null);
        return;
      }
    }

    const headers = readHeaders(content);
    if (!headers) {
      setImportStatus({ type: "error", message: "Could not read CSV headers" });
      return;
    }

    setDetectedHeaders(headers);
    const detected = detectColumns(headers);
    if (!detected.type && !isDualColumn(detected)) {
      detected.defaultType = defaultType;
    }
    setMapping(detected);
    setShowMapping(true);
    setImportStatus(null);
  }, [state, defaultType]);

  /** Read a file as ArrayBuffer and decode with BOM-aware encoding detection.
   *  Replaces reader.readAsText() which defaulted to UTF-8 and mangled
   *  UTF-16 files (common from Excel on Windows "Save As → CSV").
   *  See BUG-FIX-PLAN.md B10. Rejects with UnsupportedFileError when the file
   *  isn't CSV text (a PDF statement, a spreadsheet, an image). */
  const readFileAsDecodedText = (file: File): Promise<string> =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = (ev) => {
        const buf = ev.target?.result;
        if (!(buf instanceof ArrayBuffer)) {
          reject(new Error("Failed to read file as ArrayBuffer"));
          return;
        }
        try {
          resolve(decodeImportFile(file.name, buf));
        } catch (err) {
          reject(err instanceof Error ? err : new Error("Failed to decode CSV"));
        }
      };
      reader.onerror = () => reject(new Error("Failed to read file"));
      reader.readAsArrayBuffer(file);
    });

  /** A file that couldn't be read replaces whatever was loaded before, so the previous
   *  file's mapping and preview aren't mistaken for this one's. */
  const showReadError = useCallback((fileName: string, err: unknown) => {
    setPendingContent(null);
    setPendingFileName(null);
    setShowMapping(false);
    setDupeWarning(null);
    if (err instanceof UnsupportedFileError) {
      setImportStatus({ type: "error", message: err.message });
      return;
    }
    console.error("CSV decode failed:", err);
    setImportStatus({ type: "error", message: `Could not read "${fileName}": ${err instanceof Error ? err.message : "file could not be decoded"}` });
  }, []);

  const handleDrop = useCallback((e: DragEvent) => {
    e.preventDefault();
    setIsDragOver(false);
    const file = e.dataTransfer.files[0];
    if (file) {
      readFileAsDecodedText(file)
        .then((content) => processFile(content, file.name))
        .catch((err) => showReadError(file.name, err));
    }
  }, [processFile, showReadError]);

  const handleFileSelect = useCallback(() => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".csv,.txt";
    input.onchange = (e) => {
      const file = (e.target as HTMLInputElement).files?.[0];
      if (file) {
        readFileAsDecodedText(file)
          .then((content) => processFile(content, file.name))
          .catch((err) => showReadError(file.name, err));
      }
    };
    input.click();
  }, [processFile, showReadError]);

  const handleImport = useCallback(async () => {
    if (!pendingContent) return;

    const finalMapping = { ...mapping };
    if (!finalMapping.type && !isDualColumn(finalMapping)) {
      finalMapping.defaultType = defaultType;
    }

    if (!exchangeName.trim()) {
      setImportStatus({ type: "error", message: "Exchange name is required. Enter the exchange or platform name above before importing." });
      return;
    }
    const exchange = exchangeName.trim();
    const result = parseCSVContent(pendingContent, exchange, finalMapping);

    if (result.transactions.length === 0 && result.skippedRows.length > 0) {
      const reasons = result.skippedRows.slice(0, 3).map((r) => `Row ${r.row}: ${r.reason}`).join("\n");
      setImportStatus({ type: "error", message: `No transactions imported. ${result.skippedRows.length} rows skipped.\n${reasons}` });
      return;
    }

    // Cross-exchange duplicate check: warn if incoming transactions match existing ones
    // by date + type + amount, even if the wallet/exchange name is different.
    const { matchCount, nonMatching } = partitionLooseDuplicates(state.allTransactions, result.transactions);
    if (matchCount > 0) {
      // Show inline warning — user picks Import All, Skip Matches, or Cancel
      setDupeWarning({
        total: result.transactions.length,
        matchCount,
        allTxns: result.transactions,
        nonMatching,
        skippedRows: result.skippedRows.length,
      });
      return;
    }

    // No duplicates — import directly
    await doImport(result.transactions, result.skippedRows.length);
  }, [pendingContent, mapping, exchangeName, defaultType, state, pendingFileName]);

  /** Shared import finalization — called after duplicate resolution (or when no dupes found). */
  const doImport = useCallback(async (txns: Transaction[], skippedRows: number) => {
    const dedup = await state.addTransactionsDeduped(txns);
    setImportStatus({ type: "success", count: dedup.added, skipped: skippedRows, duplicates: dedup.duplicates, nonBtcSkipped: 0 });

    // Record import
    if (pendingContent) {
      const hash = await computeHash(pendingContent);
      await state.recordImport(hash, pendingFileName || "unknown.csv", dedup.added);
    }

    // Save mapping
    const exchange = exchangeName.trim();
    if (exchange) {
      const finalMapping = { ...mapping };
      const mappings = await state.loadMappings();
      mappings[exchange] = finalMapping;
      await state.saveMappings(mappings);
    }

    setPendingContent(null);
    setPendingFileName(null);
    setShowMapping(false);
    setDupeWarning(null);
  }, [state, pendingContent, pendingFileName, exchangeName, mapping]);

  const updateMapping = (key: keyof ColumnMapping, value: string | null) => {
    setMapping((m) => ({ ...m, [key]: value || undefined }));
    // A pending duplicate warning holds transactions parsed with the OLD mapping —
    // importing them after a mapping edit would silently ignore the edit.
    setDupeWarning(null);
  };

  return (
    <div className="p-8 max-w-4xl">
      <div className="text-center mb-6">
        <h1 className="text-3xl font-bold mb-2">Import Transactions</h1>
        <HelpPanel
          subtitle="Drop a CSV file from any exchange — columns are auto-detected."
          expandedContent={
            <>
              <p><strong>Supported formats:</strong> Coinbase, Kraken, Gemini, Strike, Cash App, River, Swan, Bisq, and any custom CSV with date, amount, and price columns.</p>
              <p><strong>Auto-detection:</strong> Column headers are matched automatically. If a column isn't recognized, use the mapping editor to assign it manually.</p>
              <p><strong>Duplicate protection:</strong> The same file can't be imported twice. Individual transactions are also de-duplicated by date, amount, and exchange.</p>
              <p><strong>Income tagging:</strong> If your CSV doesn't have a transaction type column, choose a default type (Buy, Sell, etc.) before importing.</p>
            </>
          }
        />
      </div>

      {/* Drop Zone */}
      <div
        className={`border-2 border-dashed rounded-xl p-12 text-center mb-6 transition-colors cursor-pointer ${
          isDragOver ? "border-orange-500 bg-orange-50 dark:bg-orange-900/10" : "border-gray-300 dark:border-gray-600"
        }`}
        onDragOver={(e) => { e.preventDefault(); setIsDragOver(true); }}
        onDragLeave={() => setIsDragOver(false)}
        onDrop={handleDrop}
        onClick={handleFileSelect}
      >
        <div className="text-4xl mb-3">{isDragOver ? "📂" : "📤"}</div>
        <p className="font-semibold mb-1">{pendingFileName || "Drop CSV file here"}</p>
        <p className="text-gray-400 text-sm mb-3">or</p>
        <button className="btn-secondary">Browse Files...</button>
      </div>

      {/* Template download */}
      <div className="text-center mb-4">
        <button
          className="text-xs text-orange-500 hover:text-orange-400 underline"
          onClick={async () => {
            const template = "Date,Type,Amount (BTC),Price (USD),Total (USD),Fee (USD),Exchange,Wallet,Notes\n2026-01-15,Buy,0.10000000,97500.00,9750.00,5.00,Coinbase,Coinbase,Example buy\n2026-01-20,Sell,0.05000000,99000.00,4950.00,2.50,Kraken,Kraken,Example sell";
            await saveTextFile(template, {
              defaultPath: "sovereign-tax-import-template.csv",
              filters: [{ name: "CSV", extensions: ["csv"] }],
            });
          }}
        >
          📄 Download CSV template (for manual data entry)
        </button>
      </div>

      {/* Exchange/Wallet name (required) */}
      <div className="flex items-center gap-3 mb-2">
        <span className="text-gray-500">Wallet / Exchange Name <span className="text-red-500">*</span>:</span>
        <input
          className="input w-64"
          placeholder="e.g., Coinbase, Swan, Strike"
          value={exchangeName}
          onChange={(e) => { setExchangeName(e.target.value); setDupeWarning(null); }}
        />
      </div>
      <div className="ml-[calc(0.75rem+theme(spacing.3))] mb-6">
        <span className="text-xs text-gray-400">
          Every transaction in this CSV will be tagged with this name. Use the same name consistently across all imports from the same platform
          (e.g., always "Coinbase", not sometimes "coinbase"). This is required for per-wallet cost basis tracking under IRS regulations.
        </span>
      </div>

      {/* Column Mapping */}
      {showMapping && (
        <div className="card mb-6">
          <h3 className="font-semibold mb-2">Column Mapping</h3>
          <p className="text-sm text-gray-500 mb-1">
            Columns in your file:{" "}
            {detectedHeaders.map((h, i) => {
              const mappedValues = Object.values(mapping).filter(Boolean);
              const isMapped = mappedValues.includes(h);
              return (
                <span key={h}>
                  {i > 0 && ", "}
                  <span className={isMapped
                    ? "font-medium text-green-600 dark:text-green-400"
                    : "font-medium text-orange-500 dark:text-orange-400"
                  }>
                    {h}{!isMapped && " (unmapped)"}
                  </span>
                </span>
              );
            })}
          </p>
          <p className="text-sm text-gray-500 mb-4">
            Match each field below to the correct column from your CSV. Fields marked <span className="text-red-500 font-semibold">*</span> are required. If a field was auto-detected, it's already filled in — just verify it looks right.
          </p>

          <MappingRow
            label="Date *"
            tooltip="The date the transaction occurred"
            value={mapping.date} field="date" headers={detectedHeaders} onChange={updateMapping}
          />
          <MappingRow
            label="Type"
            tooltip="Buy or Sell (or Send/Receive for transfers)"
            value={mapping.type} field="type" headers={detectedHeaders} onChange={updateMapping}
          />

          {isDualColumn(mapping) ? (
            <>
              {/* Dual-column format: Sent/Received pairs instead of Amount/Price/Total */}
              <div className="flex items-center gap-2 mt-2 mb-1 px-1">
                <span className="text-xs font-semibold text-green-600 dark:text-green-400 uppercase tracking-wider">Dual-column format detected</span>
                <span className="text-xs text-gray-400">— BTC amount and USD value are derived from Sent/Received columns</span>
              </div>
              <MappingRow
                label="Recv Qty *"
                tooltip="The received quantity (BTC for buys)"
                value={mapping.receivedQuantity} field="receivedQuantity" headers={detectedHeaders} onChange={updateMapping}
              />
              <MappingRow
                label="Recv Currency"
                tooltip="The received currency (e.g., BTC, USD)"
                value={mapping.receivedCurrency} field="receivedCurrency" headers={detectedHeaders} onChange={updateMapping}
              />
              <MappingRow
                label="Sent Qty *"
                tooltip="The sent quantity (USD for buys)"
                value={mapping.sentQuantity} field="sentQuantity" headers={detectedHeaders} onChange={updateMapping}
              />
              <MappingRow
                label="Sent Currency"
                tooltip="The sent currency (e.g., USD, BTC)"
                value={mapping.sentCurrency} field="sentCurrency" headers={detectedHeaders} onChange={updateMapping}
              />
            </>
          ) : (
            <>
              {/* Standard format: Amount, Price, Total */}
              <MappingRow
                label="Amount *"
                tooltip="The BTC quantity — how much Bitcoin, not the dollar value"
                value={mapping.amount} field="amount" headers={detectedHeaders} onChange={updateMapping}
              />
              <MappingRow
                label="Price"
                tooltip="The USD price of one Bitcoin at the time of the transaction"
                value={mapping.price} field="price" headers={detectedHeaders} onChange={updateMapping}
              />
              <MappingRow
                label="Total"
                tooltip="The total USD value of the transaction (Amount × Price)"
                value={mapping.total} field="total" headers={detectedHeaders} onChange={updateMapping}
              />
            </>
          )}

          <MappingRow
            label="Fee"
            tooltip="Trading fees or commissions charged (optional — defaults to zero)"
            value={mapping.fee} field="fee" headers={detectedHeaders} onChange={updateMapping}
          />

          {/* Fee-inclusive total override. Only relevant when both a fee and a total
              (or dual-column amounts) are mapped — otherwise there is no double-count
              to avoid. Auto-detected from the header; the user can correct it. */}
          {mapping.fee && (mapping.total || isDualColumn(mapping)) && (
            <div className="flex items-start gap-3 py-2 border-b border-gray-100 dark:border-gray-800">
              <span className="w-24 flex-shrink-0" />
              <label className="flex items-start gap-2 text-sm cursor-pointer">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={!!mapping.totalIncludesFee}
                  onChange={(e) => {
                    setMapping((m) => ({ ...m, totalIncludesFee: e.target.checked }));
                    setDupeWarning(null);
                  }}
                />
                <span>
                  <span className="font-medium">The Total column already includes fees</span>
                  <span className="block text-xs text-gray-500 dark:text-gray-400 mt-0.5">
                    {mapping.totalIncludesFee
                      ? "Fees will NOT be added again — the Total is used as-is for cost basis."
                      : "Fees will be added to the Total for buys (and subtracted for sells)."}
                    {" "}Tick this if your Total is what you actually paid or received
                    (e.g. Coinbase's "Total (inclusive of fees and/or spread)"). Getting this
                    wrong counts the fee twice.
                  </span>
                </span>
              </label>
            </div>
          )}
          {/* Wallet and Exchange columns removed — the user-entered exchange name
              above is always used as the canonical wallet/exchange for all imported
              transactions. This ensures consistent naming for IRS per-wallet tracking. */}
          <MappingRow
            label="Notes"
            tooltip="Any extra notes or description for the transaction (optional)"
            value={mapping.notes} field="notes" headers={detectedHeaders} onChange={updateMapping}
          />

          {/* Default type if no type column */}
          {!mapping.type && !isDualColumn(mapping) && (
            <div className="flex items-center gap-3 mt-4 p-3 bg-orange-50 dark:bg-orange-900/20 rounded-lg">
              <span className="text-orange-500">ℹ️</span>
              <span className="text-sm text-gray-600 dark:text-gray-400">No Type column mapped. Default type:</span>
              <select
                className="select"
                value={defaultType}
                onChange={(e) => setDefaultType(e.target.value as TransactionType)}
              >
                {Object.values(TransactionType).map((t) => (
                  <option key={t} value={t}>{TransactionTypeDisplayNames[t]}</option>
                ))}
              </select>
            </div>
          )}

          {/* Price/Total requirement notice */}
          {!isDualColumn(mapping) && !mapping.price && !mapping.total && (
            <div className="flex items-start gap-2 mt-4 p-3 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg">
              <span className="text-red-500 text-lg leading-none mt-0.5">⚠️</span>
              <div>
                <p className="text-red-600 dark:text-red-400 font-semibold text-sm">Price or Total is required</p>
                <p className="text-red-500 dark:text-red-400 text-sm mt-0.5">
                  Without a USD price or total value, tax calculations cannot be accurate. Please map your Price or Total column above.
                </p>
              </div>
            </div>
          )}

          {/* Validation */}
          {requiredFieldsMissing(mapping).length > 0 ? (
            <div className="flex items-center gap-2 mt-4 text-red-500 text-sm">
              <span>⚠️</span>
              <span>Missing required fields: {requiredFieldsMissing(mapping).join(", ")}</span>
            </div>
          ) : sharedColumnConflicts(mapping).length > 0 ? (
            <div className="flex items-start gap-2 mt-4 text-red-500 text-sm">
              <span>⚠️</span>
              <div>
                {sharedColumnConflicts(mapping).map(({ column, fields }) => (
                  <p key={column}>
                    "{column}" is selected for {fields.slice(0, -1).join(", ")} and {fields[fields.length - 1]}. Each of these needs its own column.
                  </p>
                ))}
              </div>
            </div>
          ) : (
            <div className="flex items-center gap-2 mt-4 text-green-500 text-sm">
              <span>✅</span>
              <span>All required fields mapped. Ready to import.</span>
            </div>
          )}
        </div>
      )}

      {/* Data Preview */}
      {showMapping && pendingContent && (
        <DataPreview content={pendingContent} headers={detectedHeaders} mapping={mapping} />
      )}

      {/* Import Button */}
      {pendingContent && isMappingValid(mapping) && (
        <div className="text-center mb-6">
          <button
            className="btn-primary text-lg px-8 py-3"
            disabled={!exchangeName.trim()}
            title={!exchangeName.trim() ? "Enter an exchange name above before importing" : undefined}
            onClick={handleImport}
          >
            📥 Import Transactions
          </button>
          {!exchangeName.trim() && (
            <p className="text-xs text-orange-500 mt-2">Enter an exchange name above to enable import.</p>
          )}
        </div>
      )}

      {/* Cross-exchange duplicate warning */}
      {dupeWarning && (
        <div className="p-4 rounded-lg mb-6 bg-orange-50 dark:bg-orange-900/20 border border-orange-300 dark:border-orange-700">
          <div className="flex items-start gap-2 mb-3">
            <span className="text-orange-500 text-lg leading-none mt-0.5">⚠️</span>
            <div>
              <p className="font-semibold text-orange-600 dark:text-orange-400">
                Possible duplicate import detected
              </p>
              <p className="text-sm text-gray-600 dark:text-gray-400 mt-1">
                {dupeWarning.matchCount} of {dupeWarning.total} transactions match existing records by date, type,
                and amount — but under a different exchange/wallet name. This usually means the same data was
                already imported under a different name.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-3 ml-7">
            <button
              className="btn-primary text-sm px-4 py-2"
              onClick={async () => { await doImport(dupeWarning.nonMatching, dupeWarning.skippedRows); }}
            >
              Skip Matches ({dupeWarning.nonMatching.length} new)
            </button>
            <button
              className="btn-secondary text-sm px-4 py-2"
              onClick={async () => { await doImport(dupeWarning.allTxns, dupeWarning.skippedRows); }}
            >
              Import All ({dupeWarning.total})
            </button>
            <button
              className="text-sm text-gray-500 hover:text-gray-700 dark:hover:text-gray-300 px-3 py-2"
              onClick={() => { setDupeWarning(null); }}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Status */}
      {importStatus && (
        <div className={`p-4 rounded-lg mb-6 ${importStatus.type === "success" ? "bg-green-50 dark:bg-green-900/20" : "bg-red-50 dark:bg-red-900/20"}`}>
          {importStatus.type === "success" ? (
            <div>
              <div className="flex items-center gap-2">
                <span className="text-green-500">✅</span>
                <span className="font-medium">Imported {importStatus.count} transactions</span>
                {importStatus.duplicates > 0 && <span className="text-orange-500">({importStatus.duplicates} duplicates skipped)</span>}
                {importStatus.skipped > 0 && <span className="text-gray-500">({importStatus.skipped} rows skipped)</span>}
              </div>
              <p className="text-xs text-gray-500 dark:text-gray-400 mt-2">Dates are converted to your local timezone for IRS reporting purposes. They may differ from your CSV if your exchange uses UTC.</p>
            </div>
          ) : (
            <div className="flex items-center gap-2 text-red-500">
              <span>⚠️</span>
              <span style={{ whiteSpace: "pre-line" }}>{importStatus.message}</span>
            </div>
          )}
        </div>
      )}

      {/* Transaction count */}
      {state.transactions.length > 0 && (
        <div className="flex items-center justify-between pt-4 border-t border-gray-200 dark:border-gray-700">
          <span className="text-gray-500 text-sm">📄 {state.transactions.length} transactions loaded</span>
          <button className="btn-danger text-sm" onClick={() => { setClearConfirmText(""); setClearError(null); setShowClearConfirm(true); }}>
            Clear All
          </button>
        </div>
      )}

      {/* Clear All confirmation modal — requires typing DELETE, same as Settings */}
      {showClearConfirm && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div
            className="card max-w-md w-full mx-4 p-6"
            role="dialog"
            aria-modal="true"
            aria-labelledby="import-clear-data-title"
          >
            <h3 id="import-clear-data-title" className="font-semibold text-lg mb-3 text-red-500">⚠️ Permanently Delete All Data</h3>
            <p className="text-sm mb-3">
              This will erase all {state.transactions.length} transaction{state.transactions.length === 1 ? "" : "s"} and related data
              (recorded sales, import history) from this device. <strong>This cannot be undone.</strong>
            </p>
            <p className="text-sm mb-2">
              If you haven&apos;t already, create a backup first (Cancel, then use Settings → Backup &amp; Restore).
            </p>
            <label className="block text-sm font-medium mt-4 mb-1">
              Type <code className="bg-gray-200 dark:bg-gray-800 px-1 rounded">DELETE</code> to confirm:
            </label>
            <input
              type="text"
              className="input w-full"
              value={clearConfirmText}
              onChange={(e) => setClearConfirmText(e.target.value)}
              placeholder="DELETE"
              autoComplete="off"
              spellCheck={false}
              autoFocus
              disabled={isClearing}
            />
            {clearError && (
              <p className="text-sm text-red-500 mt-2">{clearError}</p>
            )}
            <div className="flex justify-end gap-2 mt-4">
              <button
                className="btn-secondary text-sm"
                onClick={() => setShowClearConfirm(false)}
                disabled={isClearing}
              >
                Cancel
              </button>
              <button
                className="btn-danger text-sm"
                disabled={clearConfirmText !== "DELETE" || isClearing}
                onClick={async () => {
                  setClearError(null);
                  setIsClearing(true);
                  try {
                    await state.clearAllData();
                    setShowClearConfirm(false);
                    setClearConfirmText("");
                    setImportStatus(null);
                  } catch (err) {
                    setClearError(err instanceof Error ? err.message : "Failed to clear data. Please try again.");
                  } finally {
                    setIsClearing(false);
                  }
                }}
              >
                {isClearing ? "Deleting…" : "Permanently Delete"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function MappingRow({
  label, tooltip, value, field, headers, onChange,
}: {
  label: string; tooltip?: string; value?: string; field: string; headers: string[];
  onChange: (key: any, value: string | null) => void;
}) {
  return (
    <div className="flex items-center gap-3 py-2 border-b border-gray-100 dark:border-gray-800">
      <span className="w-24 font-medium text-sm flex-shrink-0 mapping-label" title={tooltip}>
        {label}
        {tooltip && <span className="ml-1 text-gray-400 text-xs cursor-help">ⓘ</span>}
      </span>
      <select
        className="select w-56"
        value={value || ""}
        onChange={(e) => onChange(field, e.target.value || null)}
      >
        <option value="">— Not mapped —</option>
        {headers.map((h) => (
          <option key={h} value={h}>{h}</option>
        ))}
      </select>
      <span>{value ? "✅" : "⚪"}</span>
    </div>
  );
}

function DataPreview({ content, headers, mapping }: {
  content: string; headers: string[]; mapping: ColumnMapping;
}) {
  // Parse first 3 data rows
  const lines = content.startsWith("\uFEFF") ? content.slice(1) : content;
  const allLines = lines.split(/\r?\n/).filter((l) => l.trim());
  if (allLines.length <= 1) return null;

  // Find header line index (first line with known columns)
  let headerIdx = 0;
  const headerFields = parseCSVLine(allLines[0]);
  const headersLower = headerFields.map((h) => h.toLowerCase().trim());
  for (let i = 0; i < allLines.length; i++) {
    const fields = parseCSVLine(allLines[i]);
    const fieldsLower = fields.map((f) => f.toLowerCase().trim());
    if (fieldsLower.some((f) => headers.map((h) => h.toLowerCase().trim()).includes(f))) {
      headerIdx = i;
      break;
    }
  }

  const dataLines = allLines.slice(headerIdx + 1, headerIdx + 4);
  if (dataLines.length === 0) return null;

  // Build header-to-index map
  const parsedHeaders = parseCSVLine(allLines[headerIdx]);
  const headerIndex: Record<string, number> = {};
  parsedHeaders.forEach((h, i) => { headerIndex[h] = i; });

  // Define which columns to show — switches between standard and dual-column layout
  const isDual = isDualColumn(mapping);
  const previewCols: { label: string; key: keyof ColumnMapping; isUSD: boolean }[] = isDual
    ? [
        { label: "Date", key: "date", isUSD: false },
        { label: "Type", key: "type", isUSD: false },
        { label: "Recv Qty", key: "receivedQuantity", isUSD: false },
        { label: "Recv Cur", key: "receivedCurrency", isUSD: false },
        { label: "Sent Qty", key: "sentQuantity", isUSD: false },
        { label: "Sent Cur", key: "sentCurrency", isUSD: false },
        { label: "Fee", key: "fee", isUSD: true },
      ]
    : [
        { label: "Date", key: "date", isUSD: false },
        { label: "Type", key: "type", isUSD: false },
        { label: "Amount", key: "amount", isUSD: false },
        { label: "Price", key: "price", isUSD: true },
        { label: "Total", key: "total", isUSD: true },
        { label: "Fee", key: "fee", isUSD: true },
        { label: "Notes", key: "notes", isUSD: false },
      ];

  const activeCols = previewCols.filter((c) => mapping[c.key]);

  // Parse rows
  const rows = dataLines.map((line) => {
    const fields = parseCSVLine(line);
    return activeCols.map((col) => {
      const mappedHeader = mapping[col.key] as string;
      const idx = headerIndex[mappedHeader];
      const raw = idx !== undefined && idx < fields.length ? fields[idx] : "";
      return { raw, isUSD: col.isUSD };
    });
  });

  const formatCell = (raw: string, isUSD: boolean) => {
    if (!raw.trim()) return "—";
    if (!isUSD) return raw;
    const cleaned = raw.replace(/[$,]/g, "").trim();
    const num = Number(cleaned);
    if (isNaN(num)) return raw;
    return `$${num.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  };

  const isZeroUSD = (raw: string, isUSD: boolean) => {
    if (!isUSD) return false;
    const cleaned = raw.replace(/[$,]/g, "").trim();
    const num = Number(cleaned);
    return !isNaN(num) && num === 0;
  };

  return (
    <div className="card mb-6">
      <h3 className="font-semibold mb-1 text-sm">Data Preview</h3>
      <p className="text-xs text-gray-500 mb-3">First {rows.length} row{rows.length !== 1 ? "s" : ""} with your current mapping — verify this looks correct before importing.</p>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-gray-200 dark:border-gray-700">
              {activeCols.map((col) => (
                <th key={col.key} className="text-left py-1.5 px-2 text-xs font-semibold text-gray-500 uppercase tracking-wider">{col.label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, ri) => (
              <tr key={ri} className="border-b border-gray-100 dark:border-gray-800">
                {row.map((cell, ci) => (
                  <td
                    key={ci}
                    className={`py-1.5 px-2 font-mono text-xs ${
                      isZeroUSD(cell.raw, cell.isUSD)
                        ? "text-orange-500 font-semibold bg-orange-50 dark:bg-orange-900/20"
                        : "text-gray-700 dark:text-gray-300"
                    }`}
                  >
                    {formatCell(cell.raw, cell.isUSD)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
