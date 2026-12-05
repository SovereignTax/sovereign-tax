import { useState } from "react";
import { setAsideUnreadableData } from "../lib/persistence";

/**
 * Shown when encrypted data files exist but the key material needed to unlock
 * them (PIN hash + salts, normally in WebView storage) is gone and no on-disk
 * mirror was found. Previously the app fell through to first-time PIN setup,
 * which minted a new salt and made the data permanently unreadable.
 *
 * Nothing here deletes data: "start fresh" only renames the data folder aside.
 */
export function KeyStoreMissing({ onStartFresh }: { onStartFresh: () => void }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isWindows = typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);

  const handleStartFresh = async () => {
    setBusy(true);
    setError(null);
    try {
      await setAsideUnreadableData();
      onStartFresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not move the data folder aside.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex items-center justify-center h-screen bg-gray-50 dark:bg-zinc-900 overflow-y-auto">
      <div className="max-w-xl w-full mx-6 my-8 p-6 rounded-xl border border-orange-500/30 bg-white dark:bg-zinc-800/60 text-sm text-gray-700 dark:text-gray-300 space-y-4">
        <h1 className="text-lg font-semibold text-gray-900 dark:text-white">
          Your data is here, but its unlock key is missing
        </h1>
        <p>
          Sovereign Tax found your encrypted data files, but not the key information needed to
          unlock them. This usually means the app's browser storage was cleared, for example by a
          cleanup utility, a system reset, or a migration to a new computer.
        </p>
        <p className="font-medium text-gray-900 dark:text-white">
          Don't set up a new PIN or reinstall yet. Your data has not been changed.
        </p>

        <div className="space-y-2">
          <h2 className="font-semibold text-gray-900 dark:text-white">Option 1: Restore from a system backup (recommended)</h2>
          <p>
            Quit Sovereign Tax. Then restore <span className="font-medium">both</span> of these folders from
            the same date in Time Machine{isWindows ? ", File History" : ""} or another system backup:
          </p>
          <ul className="list-disc pl-5 font-mono text-xs space-y-1">
            {isWindows ? (
              <>
                <li>%APPDATA%\com.sovereigntax.app</li>
                <li>%LOCALAPPDATA%\com.sovereigntax.app</li>
              </>
            ) : (
              <>
                <li>~/Library/Application Support/com.sovereigntax.app</li>
                <li>~/Library/WebKit/com.sovereigntax.app</li>
              </>
            )}
          </ul>
          <p>Reopen the app and unlock with the PIN you used on that date.</p>
        </div>

        <div className="space-y-2">
          <h2 className="font-semibold text-gray-900 dark:text-white">Option 2: Start fresh and restore a backup file</h2>
          <p>
            If you have a <span className="font-mono">.sovereigntax</span> backup, the app can move the unreadable
            data aside (it is kept, not deleted). Then you set up a new PIN and restore under
            Settings &gt; Backup &amp; Restore. Backups saved inside the app will still be listed there.
          </p>
          {!confirming ? (
            <button
              onClick={() => setConfirming(true)}
              className="px-4 py-2 rounded-lg bg-gray-200 dark:bg-white/10 hover:bg-gray-300 dark:hover:bg-white/15 font-medium"
            >
              Start fresh…
            </button>
          ) : (
            <div className="p-3 rounded-lg bg-orange-500/10 space-y-2">
              <p>
                The current data folder will be renamed to "data-unreadable-…" inside the app's folder. Only do this
                if you can't restore from a system backup.
              </p>
              <div className="flex gap-2">
                <button
                  onClick={async () => { await handleStartFresh(); }}
                  disabled={busy}
                  className="px-4 py-2 rounded-lg bg-orange-500 hover:bg-orange-600 text-white font-medium disabled:opacity-50"
                >
                  {busy ? "Moving…" : "Move data aside and continue"}
                </button>
                <button
                  onClick={() => setConfirming(false)}
                  disabled={busy}
                  className="px-4 py-2 rounded-lg bg-gray-200 dark:bg-white/10 font-medium"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
          {error && <p className="text-red-500">{error}</p>}
        </div>

        <p className="text-xs text-gray-500">
          Need help? Email support. Never send your PIN, backup password, or data files.
        </p>
      </div>
    </div>
  );
}
