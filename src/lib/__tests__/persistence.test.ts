import { vi, describe, it, expect, beforeEach, beforeAll, afterEach } from "vitest";
import { AccountingMethod } from "../types";

// ═══════════════════════════════════════════════════════
// Mock setup — must come before importing persistence
// ═══════════════════════════════════════════════════════

// Mock Tauri FS module
const mockWriteTextFile = vi.fn();
const mockReadTextFile = vi.fn();
const mockExists = vi.fn();
const mockMkdir = vi.fn();
const mockRemove = vi.fn();
const mockRename = vi.fn();

vi.mock("@tauri-apps/plugin-fs", () => ({
  readTextFile: (...args: any[]) => mockReadTextFile(...args),
  writeTextFile: (...args: any[]) => mockWriteTextFile(...args),
  exists: (...args: any[]) => mockExists(...args),
  mkdir: (...args: any[]) => mockMkdir(...args),
  remove: (...args: any[]) => mockRemove(...args),
  rename: (...args: any[]) => mockRename(...args),
  BaseDirectory: { AppData: 24 },
}));

// Mock localStorage
const lsStore: Record<string, string> = {};
const mockLocalStorage = {
  getItem: vi.fn((key: string) => lsStore[key] ?? null),
  setItem: vi.fn((key: string, value: string) => { lsStore[key] = value; }),
  removeItem: vi.fn((key: string) => { delete lsStore[key]; }),
  clear: vi.fn(() => { for (const k of Object.keys(lsStore)) delete lsStore[k]; }),
};
vi.stubGlobal("localStorage", mockLocalStorage);

// Mock window (for isTauri check)
vi.stubGlobal("window", globalThis);

// Now import persistence (uses mocked deps)
import * as persistence from "../persistence";
import { deriveEncryptionKey, generateSalt } from "../crypto";

// ═══════════════════════════════════════════════════════
// HELPERS
// ═══════════════════════════════════════════════════════

function clearLsStore() {
  for (const k of Object.keys(lsStore)) delete lsStore[k];
}

/** Enable Tauri mode by setting __TAURI_INTERNALS__ on window/globalThis */
function enableTauri() {
  (globalThis as any).__TAURI_INTERNALS__ = {};
}

function disableTauri() {
  delete (globalThis as any).__TAURI_INTERNALS__;
}

// Derive a real encryption key once (PBKDF2 is slow)
let testKey: CryptoKey;
let testSalt: string;
beforeAll(async () => {
  testSalt = generateSalt();
  testKey = await deriveEncryptionKey("1234", testSalt);
});

beforeEach(() => {
  clearLsStore();
  persistence.setEncryptionKey(null);
  disableTauri();
  mockWriteTextFile.mockReset();
  mockReadTextFile.mockReset();
  mockRename.mockReset().mockResolvedValue(undefined);
  mockExists.mockReset().mockResolvedValue(false);
  mockMkdir.mockReset();
  mockRemove.mockReset();
});

// ═══════════════════════════════════════════════════════
// Group 1: Error classes
// ═══════════════════════════════════════════════════════

describe("Error classes", () => {
  it("DecryptionError has correct name and message", () => {
    const err = new persistence.DecryptionError("bad data");
    expect(err.name).toBe("DecryptionError");
    expect(err.message).toBe("bad data");
    expect(err).toBeInstanceOf(Error);
  });

  it("StorageQuotaError has correct name and message", () => {
    const err = new persistence.StorageQuotaError("quota exceeded");
    expect(err.name).toBe("StorageQuotaError");
    expect(err.message).toBe("quota exceeded");
    expect(err).toBeInstanceOf(Error);
  });
});

// ═══════════════════════════════════════════════════════
// Group 2: Plaintext localStorage round-trips
// ═══════════════════════════════════════════════════════

describe("Plaintext localStorage", () => {
  it("loadPreferences returns defaults when nothing stored", () => {
    const prefs = persistence.loadPreferences();
    expect(prefs.selectedYear).toBe(new Date().getFullYear());
    expect(prefs.selectedMethod).toBe(AccountingMethod.FIFO);
    expect(prefs.appearanceMode).toBe("dark");
    expect(prefs.privacyBlur).toBe(false);
    expect(prefs.livePriceEnabled).toBe(true);
  });

  it("savePreferences / loadPreferences round-trip", () => {
    const prefs = {
      selectedYear: 2025,
      selectedMethod: AccountingMethod.SpecificID,
      appearanceMode: "light" as const,
      privacyBlur: true,
      livePriceEnabled: false,
    };
    persistence.savePreferences(prefs);
    const loaded = persistence.loadPreferences();
    expect(loaded.selectedYear).toBe(2025);
    expect(loaded.selectedMethod).toBe(AccountingMethod.SpecificID);
    expect(loaded.appearanceMode).toBe("light");
    expect(loaded.privacyBlur).toBe(true);
    expect(loaded.livePriceEnabled).toBe(false);
  });

  it("PIN hash/salt save, load, delete, hasPIN", () => {
    expect(persistence.hasPIN()).toBe(false);
    persistence.savePINHash("abc123");
    persistence.savePINSalt("salt456");
    expect(persistence.hasPIN()).toBe(true);
    expect(persistence.loadPINHash()).toBe("abc123");
    expect(persistence.loadPINSalt()).toBe("salt456");
    persistence.deletePINHash();
    expect(persistence.hasPIN()).toBe(false);
    expect(persistence.loadPINHash()).toBeNull();
    expect(persistence.loadPINSalt()).toBeNull();
  });

  it("encryption salt save/load", () => {
    expect(persistence.loadEncryptionSalt()).toBeNull();
    persistence.saveEncryptionSalt("enc-salt-hex");
    expect(persistence.loadEncryptionSalt()).toBe("enc-salt-hex");
  });

  it("prevEncryptionSalt save/load/clear (crash-safety)", () => {
    expect(persistence.loadPrevEncryptionSalt()).toBeNull();
    persistence.savePrevEncryptionSalt("old-salt-hex");
    expect(persistence.loadPrevEncryptionSalt()).toBe("old-salt-hex");
    persistence.clearPrevEncryptionSalt();
    expect(persistence.loadPrevEncryptionSalt()).toBeNull();
  });

  it("PIN rate limiting — attempts and lockout", () => {
    expect(persistence.loadPINAttempts()).toBe(0);
    expect(persistence.loadPINLockoutUntil()).toBe(0);
    persistence.savePINAttempts(3);
    persistence.savePINLockoutUntil(1700000000);
    expect(persistence.loadPINAttempts()).toBe(3);
    expect(persistence.loadPINLockoutUntil()).toBe(1700000000);
    persistence.clearPINAttempts();
    expect(persistence.loadPINAttempts()).toBe(0);
    expect(persistence.loadPINLockoutUntil()).toBe(0);
  });

  it("price cache save/load", () => {
    expect(persistence.loadPriceCache()).toEqual({});
    persistence.savePriceCache({ "2024-01-15": 42000 });
    expect(persistence.loadPriceCache()).toEqual({ "2024-01-15": 42000 });
  });

  it("TOS accepted save/load", () => {
    expect(persistence.hasTOSAccepted()).toBe(false);
    persistence.saveTOSAccepted();
    expect(persistence.hasTOSAccepted()).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════
// Group 3: Encrypted storage — browser mode (no Tauri)
// ═══════════════════════════════════════════════════════

describe("Encrypted storage — browser mode", () => {
  it("loadTransactionsAsync returns [] when nothing stored", async () => {
    persistence.setEncryptionKey(testKey);
    const txns = await persistence.loadTransactionsAsync();
    expect(txns).toEqual([]);
  });

  it("encrypted save/load round-trip for transactions", async () => {
    persistence.setEncryptionKey(testKey);
    const data = [{ id: "t1", date: "2024-01-01", amountBTC: 0.5 }];
    await persistence.saveTransactionsAsync(data as any);
    const loaded = await persistence.loadTransactionsAsync();
    expect(loaded).toEqual(data);
  });

  it("encrypted save/load round-trip for recorded sales", async () => {
    persistence.setEncryptionKey(testKey);
    const data = [{ id: "s1", saleDate: "2024-06-01", amountSold: 0.25 }];
    await persistence.saveRecordedSalesAsync(data as any);
    const loaded = await persistence.loadRecordedSalesAsync();
    expect(loaded).toEqual(data);
  });

  it("encrypted save/load round-trip for mappings", async () => {
    persistence.setEncryptionKey(testKey);
    const data = { Coinbase: { date: 0, amount: 1 } };
    await persistence.saveMappingsAsync(data as any);
    const loaded = await persistence.loadMappingsAsync();
    expect(loaded).toEqual(data);
  });

  it("encrypted save/load round-trip for import history", async () => {
    persistence.setEncryptionKey(testKey);
    const data = { hash1: { fileHash: "hash1", fileName: "test.csv", importDate: "2024-01-01", transactionCount: 5 } };
    await persistence.saveImportHistoryAsync(data);
    const loaded = await persistence.loadImportHistoryAsync();
    expect(loaded).toEqual(data);
  });

  it("encrypted save/load round-trip for audit log", async () => {
    persistence.setEncryptionKey(testKey);
    const data = [{ id: "a1", timestamp: "2024-01-01", action: "test", details: "detail" }];
    await persistence.saveAuditLogAsync(data as any);
    const loaded = await persistence.loadAuditLogAsync();
    expect(loaded).toEqual(data);
  });

  it("migrateToEncrypted converts plaintext data to encrypted", async () => {
    // Store plaintext JSON in localStorage (pre-encryption state)
    const txns = [{ id: "t1", date: "2024-01-01" }];
    lsStore["sovereign-tax-transactions"] = JSON.stringify(txns);

    persistence.setEncryptionKey(testKey);
    await persistence.migrateToEncrypted();

    // After migration, the raw data should no longer be parseable as plain JSON
    const raw = lsStore["sovereign-tax-transactions"];
    expect(raw).toBeDefined();
    // Encrypted data starts with a base64 string, not { or [
    expect(raw.startsWith("[")).toBe(false);
    expect(raw.startsWith("{")).toBe(false);

    // But loadTransactionsAsync can still decrypt it
    const loaded = await persistence.loadTransactionsAsync();
    expect(loaded).toEqual(txns);
  });

  it("DecryptionError thrown when decrypting with wrong key", async () => {
    // Encrypt with testKey
    persistence.setEncryptionKey(testKey);
    await persistence.saveTransactionsAsync([{ id: "t1" }] as any);

    // Try to load with a different key
    const wrongSalt = generateSalt();
    const wrongKey = await deriveEncryptionKey("9999", wrongSalt);
    persistence.setEncryptionKey(wrongKey);

    await expect(persistence.loadTransactionsAsync()).rejects.toThrow(persistence.DecryptionError);
  });

  it("clearAllData removes data keys but preserves audit log", async () => {
    persistence.setEncryptionKey(testKey);
    await persistence.saveTransactionsAsync([{ id: "t1" }] as any);
    await persistence.saveRecordedSalesAsync([{ id: "s1" }] as any);
    await persistence.saveAuditLogAsync([{ id: "a1" }] as any);

    await persistence.clearAllData();

    // Transactions and sales should be gone
    const txns = await persistence.loadTransactionsAsync();
    expect(txns).toEqual([]);
    const sales = await persistence.loadRecordedSalesAsync();
    expect(sales).toEqual([]);

    // Audit log should survive
    const audit = await persistence.loadAuditLogAsync();
    expect(audit).toEqual([{ id: "a1" }]);
  });

  it("clearAllData resets preferences to defaults", async () => {
    persistence.savePreferences({
      selectedYear: 2020,
      selectedMethod: AccountingMethod.SpecificID,
      appearanceMode: "light",
      privacyBlur: true,
      livePriceEnabled: false,
    });

    await persistence.clearAllData();

    const prefs = persistence.loadPreferences();
    expect(prefs.selectedYear).toBe(new Date().getFullYear());
    expect(prefs.selectedMethod).toBe(AccountingMethod.FIFO);
    expect(prefs.appearanceMode).toBe("dark");
  });
});

// ═══════════════════════════════════════════════════════
// Group 4: Tauri filesystem routing
// ═══════════════════════════════════════════════════════

describe("Tauri filesystem routing", () => {
  beforeEach(() => {
    enableTauri();
    // Default: mkdir succeeds, data dir "exists" after first mkdir
    mockMkdir.mockResolvedValue(undefined);
  });

  afterEach(() => {
    disableTauri();
  });

  it("saveTransactionsAsync writes to filesystem, not localStorage", async () => {
    persistence.setEncryptionKey(testKey);
    mockExists.mockResolvedValue(false); // dir doesn't exist yet
    mockWriteTextFile.mockResolvedValue(undefined);

    await persistence.saveTransactionsAsync([{ id: "t1" }] as any);

    // Should have written to filesystem — atomically: temp file, then rename over
    expect(mockWriteTextFile).toHaveBeenCalled();
    const [filename] = mockWriteTextFile.mock.calls[0];
    expect(filename).toBe("data/transactions.dat.tmp");
    expect(mockRename).toHaveBeenCalledWith("data/transactions.dat.tmp", "data/transactions.dat", expect.anything());

    // localStorage should NOT have the transactions key
    expect(lsStore["sovereign-tax-transactions"]).toBeUndefined();
  });

  it("loadTransactionsAsync reads from filesystem first", async () => {
    persistence.setEncryptionKey(testKey);

    // First, save to filesystem to get valid encrypted data
    mockExists.mockResolvedValue(true);
    mockWriteTextFile.mockResolvedValue(undefined);
    await persistence.saveTransactionsAsync([{ id: "fs-tx" }] as any);

    // Capture what was written to filesystem
    const writtenData = mockWriteTextFile.mock.calls[0][1];

    // Now set up FS to return that data
    mockExists.mockResolvedValue(true);
    mockReadTextFile.mockResolvedValue(writtenData);

    const loaded = await persistence.loadTransactionsAsync();
    expect(loaded).toEqual([{ id: "fs-tx" }]);
    expect(mockReadTextFile).toHaveBeenCalled();
  });

  it("loadTransactionsAsync falls back to localStorage when file missing", async () => {
    persistence.setEncryptionKey(testKey);

    // FS has no file
    mockExists.mockResolvedValue(false);

    // But localStorage has data (pre-migration state) — save in browser mode
    disableTauri();
    await persistence.saveTransactionsAsync([{ id: "ls-tx" }] as any);
    enableTauri();

    // Now in Tauri mode, FS file doesn't exist → falls back to localStorage
    mockExists.mockResolvedValue(false);
    const loaded = await persistence.loadTransactionsAsync();
    expect(loaded).toEqual([{ id: "ls-tx" }]);
  });

  it("migrateToFilesystem moves data from localStorage to filesystem", async () => {
    persistence.setEncryptionKey(testKey);

    // Save data to localStorage first (browser mode)
    disableTauri();
    await persistence.saveTransactionsAsync([{ id: "migrate-me" }] as any);
    const lsData = lsStore["sovereign-tax-transactions"];
    expect(lsData).toBeDefined();
    enableTauri();

    // FS file doesn't exist yet
    mockExists.mockResolvedValue(false);
    mockWriteTextFile.mockResolvedValue(undefined);

    await persistence.migrateToFilesystem();

    // Should have written to filesystem
    expect(mockWriteTextFile).toHaveBeenCalled();
    const writtenFilename = mockWriteTextFile.mock.calls.find(
      (c: any[]) => c[0] === "data/transactions.dat.tmp"
    );
    expect(writtenFilename).toBeDefined();

    // localStorage should be cleaned up
    expect(lsStore["sovereign-tax-transactions"]).toBeUndefined();
  });

  it("migrateToFilesystem skips data already on filesystem", async () => {
    persistence.setEncryptionKey(testKey);

    // FS already has the file
    mockExists.mockResolvedValue(true);
    mockReadTextFile.mockResolvedValue("already-here");

    // Also put something in localStorage
    lsStore["sovereign-tax-transactions"] = "old-data";

    await persistence.migrateToFilesystem();

    // Should NOT have written to filesystem (data already there)
    const txnWrite = mockWriteTextFile.mock.calls.find(
      (c: any[]) => c[0] === "data/transactions.dat.tmp"
    );
    expect(txnWrite).toBeUndefined();

    // BUT should have cleaned up localStorage
    expect(lsStore["sovereign-tax-transactions"]).toBeUndefined();
  });

  it("migrateToFilesystem is no-op in browser mode", async () => {
    disableTauri();
    lsStore["sovereign-tax-transactions"] = "some-data";

    await persistence.migrateToFilesystem();

    // Data should still be in localStorage
    expect(lsStore["sovereign-tax-transactions"]).toBe("some-data");
    // No FS operations
    expect(mockWriteTextFile).not.toHaveBeenCalled();
  });

  it("migrateToFilesystem leaves localStorage intact on FS write failure", async () => {
    persistence.setEncryptionKey(testKey);

    disableTauri();
    await persistence.saveTransactionsAsync([{ id: "keep-me" }] as any);
    const originalData = lsStore["sovereign-tax-transactions"];
    enableTauri();

    // FS write will fail
    mockExists.mockResolvedValue(false);
    mockWriteTextFile.mockRejectedValue(new Error("disk full"));

    await persistence.migrateToFilesystem();

    // localStorage should still have the data (not deleted)
    expect(lsStore["sovereign-tax-transactions"]).toBe(originalData);
  });

  it("clearAllData removes filesystem files", async () => {
    persistence.setEncryptionKey(testKey);
    mockExists.mockResolvedValue(true);
    mockRemove.mockResolvedValue(undefined);

    await persistence.clearAllData();

    // Should have called remove for each encrypted key except audit log
    const removedFiles = mockRemove.mock.calls.map((c: any[]) => c[0]);
    expect(removedFiles).toContain("data/transactions.dat");
    expect(removedFiles).toContain("data/recorded-sales.dat");
    expect(removedFiles).toContain("data/exchange-mappings.dat");
    expect(removedFiles).toContain("data/import-history.dat");
    // Audit log should NOT be removed
    expect(removedFiles).not.toContain("data/audit-log.dat");
  });
});

// ═══════════════════════════════════════════════════════
// Group 5: Bulk operations
// ═══════════════════════════════════════════════════════

describe("Bulk operations", () => {
  it("loadAllDataForBackup loads all data types", async () => {
    persistence.setEncryptionKey(testKey);
    await persistence.saveTransactionsAsync([{ id: "t1" }] as any);
    await persistence.saveRecordedSalesAsync([{ id: "s1" }] as any);
    await persistence.saveMappingsAsync({ CB: { date: 0 } } as any);
    await persistence.saveImportHistoryAsync({ h1: { fileHash: "h1", fileName: "f.csv", importDate: "2024-01-01", transactionCount: 1 } });
    await persistence.saveAuditLogAsync([{ id: "a1" }] as any);
    persistence.savePreferences({
      selectedYear: 2025,
      selectedMethod: AccountingMethod.FIFO,
    });

    const backup = await persistence.loadAllDataForBackup();
    expect(backup.transactions).toEqual([{ id: "t1" }]);
    expect(backup.recordedSales).toEqual([{ id: "s1" }]);
    expect(backup.mappings).toEqual({ CB: { date: 0 } });
    expect(backup.importHistory).toEqual({ h1: { fileHash: "h1", fileName: "f.csv", importDate: "2024-01-01", transactionCount: 1 } });
    expect(backup.auditLog).toEqual([{ id: "a1" }]);
    expect(backup.preferences.selectedYear).toBe(2025);
  });

  it("restoreAllData saves all data types", async () => {
    persistence.setEncryptionKey(testKey);
    const data = {
      transactions: [{ id: "r-t1" }] as any,
      recordedSales: [{ id: "r-s1" }] as any,
      mappings: { R: { date: 0 } } as any,
      importHistory: { rh: { fileHash: "rh", fileName: "r.csv", importDate: "2024-01-01", transactionCount: 2 } },
      auditLog: [{ id: "r-a1" }] as any,
      preferences: { selectedYear: 2024, selectedMethod: AccountingMethod.FIFO } as any,
    };

    await persistence.restoreAllData(data);

    expect(await persistence.loadTransactionsAsync()).toEqual(data.transactions);
    expect(await persistence.loadRecordedSalesAsync()).toEqual(data.recordedSales);
    expect(await persistence.loadMappingsAsync()).toEqual(data.mappings);
    expect(await persistence.loadImportHistoryAsync()).toEqual(data.importHistory);
    expect(await persistence.loadAuditLogAsync()).toEqual(data.auditLog);
    expect(persistence.loadPreferences().selectedYear).toBe(2024);
  });
});

// ═══════════════════════════════════════════════════════
// Group 6: Conditional save functions (encryption key present or not)
// ═══════════════════════════════════════════════════════

describe("Conditional save functions", () => {
  it("saveTransactions uses plaintext when no encryption key", async () => {
    // No encryption key set
    await persistence.saveTransactions([{ id: "plain" }] as any);
    const raw = lsStore["sovereign-tax-transactions"];
    expect(raw).toBe('[{"id":"plain"}]');
  });

  it("saveTransactions uses encryption when key is set", async () => {
    persistence.setEncryptionKey(testKey);
    await persistence.saveTransactions([{ id: "enc" }] as any);
    const raw = lsStore["sovereign-tax-transactions"];
    // Encrypted data should NOT be plain JSON
    expect(raw).toBeDefined();
    expect(raw.startsWith("[")).toBe(false);
  });

  it("saveRecordedSales uses plaintext when no encryption key", async () => {
    await persistence.saveRecordedSales([{ id: "s-plain" }] as any);
    const raw = lsStore["sovereign-tax-recorded-sales"];
    expect(raw).toBe('[{"id":"s-plain"}]');
  });

  it("saveAuditLog uses plaintext when no encryption key", async () => {
    await persistence.saveAuditLog([{ id: "a-plain" }] as any);
    const raw = lsStore["sovereign-tax-audit-log"];
    expect(raw).toBe('[{"id":"a-plain"}]');
  });
});

// ═══════════════════════════════════════════════════════
// Group 7: Error propagation (guardedSave relies on these)
// ═══════════════════════════════════════════════════════

describe("Error propagation for guardedSave", () => {
  it("saveEncrypted throws StorageQuotaError on localStorage quota exceeded (browser mode)", async () => {
    persistence.setEncryptionKey(testKey);
    // Override setItem to throw QuotaExceededError
    const quotaError = new DOMException("QuotaExceededError", "QuotaExceededError");
    Object.defineProperty(quotaError, "name", { value: "QuotaExceededError" });
    mockLocalStorage.setItem.mockImplementationOnce(() => { throw quotaError; });

    await expect(
      persistence.saveTransactionsAsync([{ id: "too-big" }] as any)
    ).rejects.toThrow(persistence.StorageQuotaError);

    // Restore normal setItem
    mockLocalStorage.setItem.mockImplementation((key: string, value: string) => { lsStore[key] = value; });
  });

  it("saveEncrypted throws on Tauri filesystem write failure", async () => {
    enableTauri();
    persistence.setEncryptionKey(testKey);
    mockExists.mockResolvedValue(true);
    mockWriteTextFile.mockRejectedValue(new Error("Permission denied"));

    await expect(
      persistence.saveTransactionsAsync([{ id: "fail" }] as any)
    ).rejects.toThrow("Permission denied");

    disableTauri();
  });

  it("loadEncrypted throws DecryptionError, not null, on corrupt encrypted data", async () => {
    persistence.setEncryptionKey(testKey);
    // Store valid encrypted data
    await persistence.saveTransactionsAsync([{ id: "ok" }] as any);

    // Corrupt it by changing characters while keeping it "encrypted-looking"
    const raw = lsStore["sovereign-tax-transactions"];
    expect(raw).toBeDefined();
    // Swap to a different key — simulates corruption from wrong key
    const wrongKey = await deriveEncryptionKey("0000", generateSalt());
    persistence.setEncryptionKey(wrongKey);

    await expect(persistence.loadTransactionsAsync()).rejects.toThrow(persistence.DecryptionError);
  });
});

// ═══════════════════════════════════════════════════════
// Group 8: changePIN crash-safety scenario
// ═══════════════════════════════════════════════════════

describe("changePIN crash-safety", () => {
  it("prevEncryptionSalt survives across save/load cycle", () => {
    // Simulate: save current salt before changePIN
    const currentSalt = "abc123def456";
    persistence.savePrevEncryptionSalt(currentSalt);

    // Simulate: app crashes here, new salt already written
    persistence.saveEncryptionSalt("new-salt-789");

    // On next unlock: prevSalt is available for recovery
    expect(persistence.loadPrevEncryptionSalt()).toBe(currentSalt);
    expect(persistence.loadEncryptionSalt()).toBe("new-salt-789");

    // After successful recovery, clear prev
    persistence.clearPrevEncryptionSalt();
    expect(persistence.loadPrevEncryptionSalt()).toBeNull();
  });

  it("data encrypted with old key is recoverable via prevSalt", async () => {
    // Encrypt data with key A
    const saltA = generateSalt();
    const keyA = await deriveEncryptionKey("1234", saltA);
    persistence.setEncryptionKey(keyA);
    await persistence.saveTransactions([{ id: "important-data" }] as any);

    // Simulate partial changePIN: save prevSalt, change to key B
    persistence.savePrevEncryptionSalt(saltA);
    const saltB = generateSalt();
    persistence.saveEncryptionSalt(saltB);
    const keyB = await deriveEncryptionKey("5678", saltB);
    persistence.setEncryptionKey(keyB);

    // Crash happens here — data is still encrypted with key A
    // On next unlock: try key B first (from new salt) — fails
    await expect(persistence.loadTransactionsAsync()).rejects.toThrow(persistence.DecryptionError);

    // Recovery: use prevSalt to re-derive key A
    const recoveredSalt = persistence.loadPrevEncryptionSalt();
    expect(recoveredSalt).toBe(saltA);
    const keyARecovered = await deriveEncryptionKey("1234", recoveredSalt!);
    persistence.setEncryptionKey(keyARecovered);

    // Data is now readable again
    const loaded = await persistence.loadTransactionsAsync();
    expect(loaded).toEqual([{ id: "important-data" }]);
  });
});

// ═══════════════════════════════════════════════════════
// Group 9: E5 — Change PIN two-phase commit (crash-safe re-encryption)
// ═══════════════════════════════════════════════════════

describe("E5 — PIN change two-phase commit", () => {
  beforeEach(() => {
    clearLsStore();
    disableTauri();
    persistence.setEncryptionKey(null);
  });

  async function setupOldData() {
    const saltA = generateSalt();
    const keyA = await deriveEncryptionKey("1234", saltA);
    persistence.saveEncryptionSalt(saltA);
    persistence.savePINHash("old-hash");
    persistence.savePINSalt("old-pin-salt");
    persistence.setEncryptionKey(keyA);
    await persistence.saveTransactions([{ id: "real-data" }] as any);
    return { saltA, keyA };
  }

  it("happy path: stage → commit → promote re-encrypts under the new key", async () => {
    await setupOldData();

    // Stage with new key
    const saltB = generateSalt();
    const keyB = await deriveEncryptionKey("5678", saltB);
    persistence.setEncryptionKey(keyB);
    await persistence.stageAllDataForPinChange({
      transactions: [{ id: "real-data" }] as any,
      recordedSales: [],
      mappings: {},
      importHistory: {},
      auditLog: [],
    });
    persistence.savePinChangeCommit({ encSalt: saltB, pinHash: "new-hash", pinSalt: "new-pin-salt" });
    persistence.saveEncryptionSalt(saltB);
    persistence.savePINHash("new-hash");
    persistence.savePINSalt("new-pin-salt");
    await persistence.promoteStagedFiles();
    persistence.clearPinChangeCommit();

    // New key decrypts the real file
    const loaded = await persistence.loadTransactionsAsync();
    expect(loaded).toEqual([{ id: "real-data" }]);
    expect(persistence.loadPinChangeCommit()).toBeNull();
  });

  it("crash BEFORE commit: recovery discards staging, old PIN + old key still work", async () => {
    const { keyA } = await setupOldData();

    // Stage with new key, then crash (no commit written)
    const saltB = generateSalt();
    const keyB = await deriveEncryptionKey("5678", saltB);
    persistence.setEncryptionKey(keyB);
    await persistence.stageAllDataForPinChange({
      transactions: [{ id: "real-data" }] as any,
      recordedSales: [],
      mappings: {},
      importHistory: {},
      auditLog: [],
    });

    // Next launch: recovery runs before key derivation
    await persistence.finishPinChangeRecovery();

    // Credentials unchanged — old PIN hash still authoritative
    expect(persistence.loadPINHash()).toBe("old-hash");
    // Old key still decrypts the (untouched) real file
    persistence.setEncryptionKey(keyA);
    const loaded = await persistence.loadTransactionsAsync();
    expect(loaded).toEqual([{ id: "real-data" }]);
  });

  it("crash AFTER commit, before promote: recovery applies new credentials and finishes", async () => {
    await setupOldData();

    // Stage + commit with new key, then crash before applying credentials/promote
    const saltB = generateSalt();
    const keyB = await deriveEncryptionKey("5678", saltB);
    persistence.setEncryptionKey(keyB);
    await persistence.stageAllDataForPinChange({
      transactions: [{ id: "real-data" }] as any,
      recordedSales: [],
      mappings: {},
      importHistory: {},
      auditLog: [],
    });
    persistence.savePinChangeCommit({ encSalt: saltB, pinHash: "new-hash", pinSalt: "new-pin-salt" });

    // Next launch: recovery finishes the job
    await persistence.finishPinChangeRecovery();

    // New credentials applied
    expect(persistence.loadPINHash()).toBe("new-hash");
    expect(persistence.loadPINSalt()).toBe("new-pin-salt");
    expect(persistence.loadEncryptionSalt()).toBe(saltB);
    expect(persistence.loadPinChangeCommit()).toBeNull();

    // The new PIN's key decrypts the promoted real file
    persistence.setEncryptionKey(keyB);
    const loaded = await persistence.loadTransactionsAsync();
    expect(loaded).toEqual([{ id: "real-data" }]);
  });

  it("recovery is idempotent — running twice is harmless", async () => {
    await setupOldData();
    await persistence.finishPinChangeRecovery();
    await persistence.finishPinChangeRecovery();
    expect(persistence.loadPINHash()).toBe("old-hash");
  });
});

// ═══════════════════════════════════════════════════════
// Group: Atomic backup restore (staged side-key swap)
// ═══════════════════════════════════════════════════════

describe("Atomic backup restore", () => {
  const oldData = [{ id: "old-txn" }] as any;
  const newData = {
    transactions: [{ id: "new-txn" }] as any,
    recordedSales: [{ id: "new-sale" }] as any,
    mappings: { NEW: { date: 0 } } as any,
    importHistory: { nh: { fileHash: "nh", fileName: "n.csv", importDate: "2025-01-01", transactionCount: 3 } },
    auditLog: [{ id: "new-audit" }] as any,
    preferences: { selectedYear: 2023, selectedMethod: AccountingMethod.FIFO } as any,
  };

  async function setupExistingData() {
    persistence.setEncryptionKey(testKey);
    await persistence.saveTransactionsAsync(oldData);
    persistence.savePreferences({ selectedYear: 2025, selectedMethod: AccountingMethod.FIFO });
  }

  it("happy path: real data replaced, prefs applied, no staged keys or marker left", async () => {
    await setupExistingData();

    await persistence.restoreAllData(newData);

    expect(await persistence.loadTransactionsAsync()).toEqual(newData.transactions);
    expect(await persistence.loadRecordedSalesAsync()).toEqual(newData.recordedSales);
    expect(await persistence.loadMappingsAsync()).toEqual(newData.mappings);
    expect(await persistence.loadImportHistoryAsync()).toEqual(newData.importHistory);
    expect(await persistence.loadAuditLogAsync()).toEqual(newData.auditLog);
    expect(persistence.loadPreferences().selectedYear).toBe(2023);
    expect(persistence.loadRestoreCommit()).toBeNull();
    expect(Object.keys(lsStore).filter((k) => k.endsWith("-staged"))).toEqual([]);
  });

  it("staging failure: throws RestoreStagingError, existing data untouched, staging discarded", async () => {
    await setupExistingData();

    // First setItem inside restoreAllData is the staged transactions write — fail it.
    mockLocalStorage.setItem.mockImplementationOnce(() => {
      throw new Error("disk full");
    });

    await expect(persistence.restoreAllData(newData)).rejects.toThrow(
      persistence.RestoreStagingError
    );

    // Existing data is exactly as it was
    expect(await persistence.loadTransactionsAsync()).toEqual(oldData);
    expect(persistence.loadPreferences().selectedYear).toBe(2025);
    // No marker, no staged leftovers
    expect(persistence.loadRestoreCommit()).toBeNull();
    expect(Object.keys(lsStore).filter((k) => k.endsWith("-staged"))).toEqual([]);
  });

  it("crash AFTER commit marker, before promote: unlock recovery finishes the restore", async () => {
    await setupExistingData();

    // Simulate the state at a crash between commit and promote: staged files
    // written, marker present, real files still old.
    await persistence.stageAllDataForPinChange({
      transactions: newData.transactions,
      recordedSales: newData.recordedSales,
      mappings: newData.mappings,
      importHistory: newData.importHistory,
      auditLog: newData.auditLog,
    });
    persistence.saveRestoreCommit({ preferences: newData.preferences });

    // Next launch: recovery runs during unlock
    await persistence.finishPinChangeRecovery();

    expect(await persistence.loadTransactionsAsync()).toEqual(newData.transactions);
    expect(await persistence.loadRecordedSalesAsync()).toEqual(newData.recordedSales);
    expect(persistence.loadPreferences().selectedYear).toBe(2023);
    expect(persistence.loadRestoreCommit()).toBeNull();
    expect(Object.keys(lsStore).filter((k) => k.endsWith("-staged"))).toEqual([]);
  });

  it("crash BEFORE commit marker: unlock recovery discards staging, old data authoritative", async () => {
    await setupExistingData();

    await persistence.stageAllDataForPinChange({
      transactions: newData.transactions,
      recordedSales: newData.recordedSales,
      mappings: newData.mappings,
      importHistory: newData.importHistory,
      auditLog: newData.auditLog,
    });
    // No marker written — crash happened before the commit point.

    await persistence.finishPinChangeRecovery();

    expect(await persistence.loadTransactionsAsync()).toEqual(oldData);
    expect(persistence.loadPreferences().selectedYear).toBe(2025);
    expect(Object.keys(lsStore).filter((k) => k.endsWith("-staged"))).toEqual([]);
  });

  it("restore recovery is idempotent — running twice is harmless", async () => {
    await setupExistingData();
    await persistence.stageAllDataForPinChange({
      transactions: newData.transactions,
      recordedSales: newData.recordedSales,
      mappings: newData.mappings,
      importHistory: newData.importHistory,
      auditLog: newData.auditLog,
    });
    persistence.saveRestoreCommit({ preferences: newData.preferences });

    await persistence.finishPinChangeRecovery();
    await persistence.finishPinChangeRecovery();

    expect(await persistence.loadTransactionsAsync()).toEqual(newData.transactions);
    expect(persistence.loadRestoreCommit()).toBeNull();
  });

  it("loadRestoreCommit rejects garbage", () => {
    lsStore["sovereign-tax-restore-commit"] = "not json {{";
    expect(persistence.loadRestoreCommit()).toBeNull();
    lsStore["sovereign-tax-restore-commit"] = JSON.stringify({ nope: true });
    expect(persistence.loadRestoreCommit()).toBeNull();
    lsStore["sovereign-tax-restore-commit"] = JSON.stringify({ preferences: null });
    expect(persistence.loadRestoreCommit()).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════
// Key store safety — WebView storage wipe must never orphan encrypted data
// ═══════════════════════════════════════════════════════

describe("Key store safety (credentials mirror + missing-salt guard)", () => {
  // Virtual $APPDATA filesystem backed by the fs mocks
  let fsStore: Record<string, string>;

  beforeEach(() => {
    fsStore = {};
    enableTauri();
    mockExists.mockImplementation(async (p: string) =>
      p in fsStore || Object.keys(fsStore).some((k) => k.startsWith(p + "/")));
    mockReadTextFile.mockImplementation(async (p: string) => {
      if (!(p in fsStore)) throw new Error("ENOENT " + p);
      return fsStore[p];
    });
    mockWriteTextFile.mockImplementation(async (p: string, d: string) => { fsStore[p] = d; });
    mockRename.mockImplementation(async (from: string, to: string) => {
      for (const k of Object.keys(fsStore)) {
        if (k === from || k.startsWith(from + "/")) {
          fsStore[to + k.slice(from.length)] = fsStore[k];
          delete fsStore[k];
        }
      }
    });
    mockMkdir.mockResolvedValue(undefined);
  });

  afterEach(() => disableTauri());

  /** Simulate an existing user: credentials in localStorage + encrypted .dat on disk */
  async function existingUser() {
    persistence.savePINHash("pin-hash-A");
    persistence.savePINSalt("pin-salt-A");
    persistence.saveEncryptionSalt(testSalt);
    persistence.setEncryptionKey(testKey);
    await persistence.saveTransactionsAsync([{ id: "johns-data" }] as any);
    persistence.setEncryptionKey(null);
  }

  /** Simulate macOS / a cleanup tool clearing ~/Library/WebKit/<app> */
  function wipeWebViewStorage() {
    clearLsStore();
  }

  it("saveCredentialsFile mirrors the localStorage triplet to data/credentials.json", async () => {
    await existingUser();
    await persistence.saveCredentialsFile();
    const saved = JSON.parse(fsStore["data/credentials.json"]);
    expect(saved).toMatchObject({ version: 1, pinHash: "pin-hash-A", pinSalt: "pin-salt-A", encSalt: testSalt });
    expect(typeof saved.savedAt).toBe("string");
  });

  it("saveCredentialsFile skips an incomplete triplet and is a no-op in browser mode", async () => {
    persistence.savePINHash("only-hash");
    await persistence.saveCredentialsFile();
    expect(fsStore["data/credentials.json"]).toBeUndefined();

    disableTauri();
    await persistence.saveCredentialsFile({ pinHash: "h", pinSalt: "s", encSalt: "e" });
    expect(mockWriteTextFile).not.toHaveBeenCalled();
  });

  it("prepareCredentials returns ok when credentials are present", async () => {
    await existingUser();
    expect(await persistence.prepareCredentials()).toBe("ok");
  });

  it("prepareCredentials returns ok on a fresh install with no data", async () => {
    expect(await persistence.prepareCredentials()).toBe("ok");
    expect(persistence.hasPIN()).toBe(false);
  });

  it("full wipe: restores all credentials from disk and the original key decrypts the data", async () => {
    await existingUser();
    await persistence.saveCredentialsFile();
    wipeWebViewStorage();
    expect(persistence.hasPIN()).toBe(false);

    expect(await persistence.prepareCredentials()).toBe("restored");
    expect(persistence.loadPINHash()).toBe("pin-hash-A");
    expect(persistence.loadPINSalt()).toBe("pin-salt-A");
    expect(persistence.loadEncryptionSalt()).toBe(testSalt);

    const key = await deriveEncryptionKey("1234", persistence.loadEncryptionSalt()!);
    persistence.setEncryptionKey(key);
    expect(await persistence.loadTransactionsAsync()).toEqual([{ id: "johns-data" }]);
  });

  it("partial wipe: fills only the missing encryption salt when the PIN hash matches", async () => {
    await existingUser();
    await persistence.saveCredentialsFile();
    delete lsStore["sovereign-tax-encryption-salt"];

    expect(await persistence.prepareCredentials()).toBe("restored");
    expect(persistence.loadEncryptionSalt()).toBe(testSalt);
    expect(persistence.loadPINHash()).toBe("pin-hash-A");
  });

  it("does not mix credential sets when the local PIN hash differs from the mirror", async () => {
    await existingUser();
    await persistence.saveCredentialsFile();
    delete lsStore["sovereign-tax-encryption-salt"];
    persistence.savePINHash("some-other-hash");

    expect(await persistence.prepareCredentials()).toBe("missing");
    expect(persistence.loadEncryptionSalt()).toBeNull();
  });

  it("returns missing (blocks first-time setup) when data exists but no mirror was ever written", async () => {
    await existingUser();
    wipeWebViewStorage();
    expect(await persistence.prepareCredentials()).toBe("missing");
  });

  it("ignores a corrupt credentials file", async () => {
    await existingUser();
    wipeWebViewStorage();
    fsStore["data/credentials.json"] = "{not json";
    expect(await persistence.prepareCredentials()).toBe("missing");
  });

  it("hasEncryptedData detects ciphertext on disk and in localStorage, not plaintext", async () => {
    expect(await persistence.hasEncryptedData()).toBe(false);
    fsStore["data/transactions.dat"] = "[]";
    expect(await persistence.hasEncryptedData()).toBe(false);

    await existingUser();
    expect(await persistence.hasEncryptedData()).toBe(true);

    disableTauri();
    clearLsStore();
    expect(await persistence.hasEncryptedData()).toBe(false);
    persistence.setEncryptionKey(testKey);
    await persistence.saveTransactionsAsync([{ id: "x" }] as any);
    persistence.setEncryptionKey(null);
    expect(await persistence.hasEncryptedData()).toBe(true);
  });

  it("setAsideUnreadableData renames the data folder (never deletes) and clears partial credentials", async () => {
    await existingUser();
    delete lsStore["sovereign-tax-encryption-salt"];
    const original = fsStore["data/transactions.dat"];

    const movedTo = await persistence.setAsideUnreadableData();
    expect(movedTo).toMatch(/^data-unreadable-/);
    expect(fsStore[`${movedTo}/transactions.dat`]).toBe(original);
    expect(fsStore["data/transactions.dat"]).toBeUndefined();
    expect(mockRemove).not.toHaveBeenCalled();
    expect(persistence.hasPIN()).toBe(false);
    expect(persistence.loadPINSalt()).toBeNull();

    // After setting aside, a fresh setup is allowed
    expect(await persistence.prepareCredentials()).toBe("ok");
  });

  it("finishPinChangeRecovery mirrors the committed (new) credentials to disk", async () => {
    await existingUser();
    await persistence.saveCredentialsFile();
    persistence.savePinChangeCommit({ encSalt: "new-enc", pinHash: "new-hash", pinSalt: "new-pin-salt" });

    await persistence.finishPinChangeRecovery();
    const saved = JSON.parse(fsStore["data/credentials.json"]);
    expect(saved).toMatchObject({ encSalt: "new-enc", pinHash: "new-hash", pinSalt: "new-pin-salt" });
  });
});
