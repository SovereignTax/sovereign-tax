import { useEffect, useState } from "react";
import { AppStateProvider, useAppState } from "./lib/app-state";
import { Sidebar } from "./components/Sidebar";
import { LockScreen } from "./components/LockScreen";
import { SetupPIN } from "./components/SetupPIN";
import { TermsOfService } from "./components/TermsOfService";
import { HoldingsView } from "./components/HoldingsView";
import { ImportView } from "./components/ImportView";
import { TransactionsView } from "./components/TransactionsView";
import { TaxReportView } from "./components/TaxReportView";
import { SimulationView } from "./components/SimulationView";
import { AddTransactionView } from "./components/AddTransactionView";
import { ComparisonView } from "./components/ComparisonView";
import { SettingsView } from "./components/SettingsView";
import { IncomeView } from "./components/IncomeView";
import { AuditLogView } from "./components/AuditLogView";
import { TaxLossHarvestingView } from "./components/TaxLossHarvestingView";
import { MultiYearDashboardView } from "./components/MultiYearDashboardView";
import { LotMaturityView } from "./components/LotMaturityView";
import { ReconciliationView } from "./components/ReconciliationView";
import { ReviewView } from "./components/ReviewView";
import { hasPIN, hasTOSAccepted, prepareCredentials, CredentialStatus } from "./lib/persistence";
import { KeyStoreMissing } from "./components/KeyStoreMissing";
import { loadBackupReminderState, shouldShowBackupReminder, snoozeBackupReminder, BACKUP_REMINDER_DAYS } from "./lib/backup";

function SaveErrorBanner() {
  const { saveError, clearSaveError } = useAppState();
  if (!saveError) return null;
  return (
    <div className="flex items-center gap-3 px-4 py-2.5 bg-orange-500/90 text-white text-sm shrink-0">
      <span className="shrink-0">💾</span>
      <span className="flex-1 truncate">Your data is safe in memory. We recommend creating a backup via Settings to keep a copy on disk.</span>
      <button
        onClick={clearSaveError}
        className="shrink-0 px-2 py-0.5 rounded bg-white/20 hover:bg-white/30 text-xs font-medium transition-colors"
      >
        Got it
      </button>
    </div>
  );
}

/** Nudges the user when there's data and no backup saved outside the app's own
 *  folder in the last 30 days. In-app backups share a folder with the live data. */
function BackupReminderBanner() {
  const { transactions, selectedNav, setSelectedNav } = useAppState();
  const [state, setState] = useState(() => loadBackupReminderState());
  // Re-read when navigating (Settings records a new external backup)
  useEffect(() => { setState(loadBackupReminderState()); }, [selectedNav]);

  if (selectedNav === "settings") return null;
  if (!shouldShowBackupReminder(state, transactions.length > 0)) return null;

  const never = !state.lastExternalBackupAt;
  return (
    <div className="flex items-center gap-3 px-4 py-2 bg-orange-500/10 border-b border-orange-500/30 text-sm text-gray-800 dark:text-gray-200 shrink-0">
      <span className="flex-1">
        {never
          ? "You haven't saved a backup outside the app yet. If this computer's app folder is lost, your data goes with it."
          : `It's been over ${BACKUP_REMINDER_DAYS} days since your last backup outside the app.`}
      </span>
      <button
        onClick={() => setSelectedNav("settings")}
        className="shrink-0 px-3 py-1 rounded bg-orange-500 hover:bg-orange-600 text-white text-xs font-medium"
      >
        Back up now
      </button>
      <button
        onClick={() => setState(snoozeBackupReminder())}
        className="shrink-0 px-2 py-1 rounded text-xs text-gray-500 hover:text-gray-700 dark:hover:text-gray-300"
      >
        Remind me in a week
      </button>
    </div>
  );
}

function AppContent() {
  const { isUnlocked, selectedNav } = useAppState();
  const [tosAccepted, setTosAccepted] = useState(() => hasTOSAccepted());
  // Startup credential check — restores key material from the on-disk mirror if
  // WebView storage was wiped, and blocks first-time setup if encrypted data exists
  // without its key (setup would mint a new salt and orphan the data forever).
  const [credStatus, setCredStatus] = useState<CredentialStatus | "checking">("checking");
  useEffect(() => {
    let cancelled = false;
    prepareCredentials()
      .then((status) => { if (!cancelled) setCredStatus(status); })
      .catch((e) => {
        console.error("Credential check failed:", e);
        // Fail closed: if we can't verify, don't offer first-time setup over possible data.
        if (!cancelled) setCredStatus("missing");
      });
    return () => { cancelled = true; };
  }, []);

  if (!isUnlocked) {
    if (credStatus === "checking") {
      return <div className="h-screen bg-gray-50 dark:bg-zinc-900" />;
    }
    if (credStatus === "missing") {
      return <KeyStoreMissing onStartFresh={() => setCredStatus("ok")} />;
    }
    // First-time user: show TOS before PIN setup
    if (!hasPIN()) {
      if (!tosAccepted) {
        return <TermsOfService onAccepted={() => setTosAccepted(true)} />;
      }
      return <SetupPIN isInitialSetup />;
    }
    // Returning user: go straight to lock screen
    return <LockScreen />;
  }

  const renderPage = () => {
    switch (selectedNav) {
      case "import": return <ImportView />;
      case "transactions": return <TransactionsView />;
      case "holdings": return <HoldingsView />;
      case "review": return <ReviewView />;
      case "taxReport": return <TaxReportView />;
      case "simulation": return <SimulationView />;
      case "addTransaction": return <AddTransactionView />;
      case "comparison": return <ComparisonView />;
      case "income": return <IncomeView />;
      case "auditLog": return <AuditLogView />;
      case "taxLossHarvesting": return <TaxLossHarvestingView />;
      case "multiYear": return <MultiYearDashboardView />;
      case "lotMaturity": return <LotMaturityView />;
      case "reconciliation": return <ReconciliationView />;
      case "settings": return <SettingsView />;
      default: return <HoldingsView />;
    }
  };

  return (
    <div className="flex flex-col h-screen overflow-hidden">
      <SaveErrorBanner />
      <BackupReminderBanner />
      {/* Help bar */}
      <div className="flex items-center justify-end px-4 py-1.5 border-b border-gray-200 dark:border-white/[0.06] bg-gray-50 dark:bg-white/[0.02] shrink-0">
        <a
          href="https://sovereigntax.io/help.html"
          target="_blank"
          rel="noopener noreferrer"
          className="text-xs font-medium text-orange-500 hover:text-orange-400 transition-colors flex items-center gap-1.5 bg-orange-500/10 hover:bg-orange-500/15 px-3 py-1 rounded-full"
        >
          <span>❓</span>
          <span>Help Guide</span>
          <span className="text-[10px]">↗</span>
        </a>
      </div>
      <div className="flex flex-1 overflow-hidden">
        <Sidebar />
        <main className="flex-1 overflow-y-auto">
          {renderPage()}
        </main>
      </div>
    </div>
  );
}

export default function App() {
  return (
    <AppStateProvider>
      <AppContent />
    </AppStateProvider>
  );
}
