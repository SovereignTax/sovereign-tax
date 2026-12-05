import { Transaction, SaleRecord, ColumnMapping, ImportRecord, Preferences } from "./models";
import { AuditEntry } from "./audit";
import { deriveEncryptionKey, encryptData, decryptData, generateSalt } from "./crypto";
import { saveTextFile } from "./file-save";
import { readTextFile, writeTextFile, readDir, exists, mkdir, remove, BaseDirectory } from "@tauri-apps/plugin-fs";

/**
 * Encrypted backup format (v2):
 * The .sovereigntax file contains a JSON envelope with an encrypted data payload.
 * Encryption: AES-256-GCM with a key derived from a user-chosen backup password
 * via PBKDF2-HMAC-SHA256 (600,000 iterations).
 *
 * Backward compatibility: v1 backups (plaintext JSON) are detected and parsed
 * with a warning that they are unencrypted.
 */

const BACKUP_VERSION = 2;

export interface BackupData {
  transactions: Transaction[];
  recordedSales: SaleRecord[];
  mappings: Record<string, ColumnMapping>;
  importHistory: Record<string, ImportRecord>;
  auditLog: AuditEntry[];
  preferences: Preferences;
}

/** v2 encrypted backup envelope */
export interface EncryptedBackupBundle {
  version: 2;
  created: string;
  salt: string; // Hex-encoded PBKDF2 salt for password key derivation
  encrypted: string; // Base64-encoded AES-256-GCM ciphertext of BackupData JSON
}

/** v1 legacy plaintext backup (for backward compatibility) */
export interface LegacyBackupBundle {
  version: 1;
  created: string;
  checksum: string;
  data: BackupData;
}

export type BackupBundle = EncryptedBackupBundle | LegacyBackupBundle;

/** Result of parsing a backup — includes the data and whether it was encrypted */
export interface BackupParseResult {
  data: BackupData;
  wasEncrypted: boolean;
  created: string;
}

/** Compute SHA-256 hash for integrity check (used by legacy v1 format) */
async function computeChecksum(data: string): Promise<string> {
  const encoded = new TextEncoder().encode(data);
  const hashBuffer = await crypto.subtle.digest("SHA-256", encoded);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Create an encrypted backup bundle.
 * Derives an AES-256-GCM key from the password via PBKDF2, encrypts all data.
 */
export async function createBackupBundle(
  transactions: Transaction[],
  recordedSales: SaleRecord[],
  mappings: Record<string, ColumnMapping>,
  importHistory: Record<string, ImportRecord>,
  auditLog: AuditEntry[],
  preferences: Preferences,
  password: string
): Promise<EncryptedBackupBundle> {
  const data: BackupData = {
    transactions,
    recordedSales,
    mappings,
    importHistory,
    auditLog,
    preferences,
  };

  // Generate a fresh salt for this backup's key derivation
  const salt = generateSalt();

  // Derive AES-256-GCM key from the backup password
  const key = await deriveEncryptionKey(password, salt);

  // Encrypt the data payload
  const plaintext = JSON.stringify(data);
  const encrypted = await encryptData(plaintext, key);

  return {
    version: BACKUP_VERSION,
    created: new Date().toISOString(),
    salt,
    encrypted,
  };
}

/**
 * Parse and decrypt a backup bundle.
 * Supports both v2 (encrypted) and v1 (legacy plaintext) formats.
 *
 * @param json - Raw file content
 * @param password - Backup password (required for v2, ignored for v1)
 * @returns Parsed backup data with encryption status
 */
export async function parseBackupBundle(json: string, password?: string): Promise<BackupParseResult> {
  const parsed = JSON.parse(json);

  if (!parsed.version) {
    throw new Error("Invalid backup file format — missing version");
  }

  // v2: encrypted backup
  if (parsed.version === 2) {
    return parseEncryptedBackup(parsed as EncryptedBackupBundle, password);
  }

  // v1: legacy plaintext backup
  if (parsed.version === 1) {
    return parseLegacyBackup(parsed as LegacyBackupBundle);
  }

  throw new Error(`Unsupported backup version: ${parsed.version}`);
}

/** Detect if a backup file is v2 encrypted (used by UI to decide whether to show password prompt) */
export function isEncryptedBackup(json: string): boolean {
  try {
    const parsed = JSON.parse(json);
    return parsed.version === 2;
  } catch {
    return false;
  }
}

/** Parse v2 encrypted backup */
async function parseEncryptedBackup(
  bundle: EncryptedBackupBundle,
  password?: string
): Promise<BackupParseResult> {
  if (!bundle.salt || !bundle.encrypted) {
    throw new Error("Invalid encrypted backup — missing salt or encrypted data");
  }

  if (!password) {
    throw new Error("This backup is encrypted. A password is required to restore it.");
  }

  // Derive the decryption key from the password + stored salt
  const key = await deriveEncryptionKey(password, bundle.salt);

  // Decrypt the data payload
  let decryptedJson: string;
  try {
    decryptedJson = await decryptData(bundle.encrypted, key);
  } catch {
    throw new Error("Incorrect backup password. Please try again.");
  }

  // Parse and validate
  const data = JSON.parse(decryptedJson) as BackupData;
  validateBackupData(data);

  return {
    data,
    wasEncrypted: true,
    created: bundle.created,
  };
}

/** Parse v1 legacy plaintext backup */
async function parseLegacyBackup(bundle: LegacyBackupBundle): Promise<BackupParseResult> {
  if (!bundle.data || !bundle.checksum) {
    throw new Error("Invalid backup file format");
  }

  // Verify checksum
  const dataStr = JSON.stringify(bundle.data);
  const expectedChecksum = await computeChecksum(dataStr);
  if (expectedChecksum !== bundle.checksum) {
    throw new Error("Backup integrity check failed — file may be corrupted");
  }

  validateBackupData(bundle.data);

  return {
    data: bundle.data,
    wasEncrypted: false,
    created: bundle.created,
  };
}

/** Validate that backup data has required fields and default the optional sections.
 *  Defaulting matters: restoring a payload with `importHistory: undefined` would
 *  encrypt the string "undefined"/"" into storage, and JSON.parse on the next unlock
 *  throws inside loadEncrypted — bricking every subsequent unlock. */
function validateBackupData(data: BackupData): void {
  if (!Array.isArray(data.transactions)) {
    throw new Error("Invalid backup: missing transactions array");
  }
  if (!Array.isArray(data.recordedSales)) {
    throw new Error("Invalid backup: missing recorded sales array");
  }
  if (!data.mappings || typeof data.mappings !== "object" || Array.isArray(data.mappings)) {
    data.mappings = {};
  }
  if (!data.importHistory || typeof data.importHistory !== "object" || Array.isArray(data.importHistory)) {
    data.importHistory = {};
  }
  if (!Array.isArray(data.auditLog)) {
    data.auditLog = [];
  }
  if (!data.preferences || typeof data.preferences !== "object") {
    data.preferences = {} as Preferences;
  }
}

/** Save backup as .sovereigntax file via native save dialog. Returns true if saved, false if cancelled. */
export async function downloadBackup(bundle: EncryptedBackupBundle): Promise<boolean> {
  const json = JSON.stringify(bundle);
  const dateStr = new Date().toISOString().split("T")[0];
  return saveTextFile(json, {
    defaultPath: `sovereign-tax-backup-${dateStr}.sovereigntax`,
    filters: [{ name: "Sovereign Tax Backup", extensions: ["sovereigntax"] }],
  });
}

// ---------------------------------------------------------------------------
// In-App Backup Management — saves backups to $APPDATA/backups/
// ---------------------------------------------------------------------------

const BACKUPS_DIR = "backups";
const isTauri = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/** Ensure $APPDATA/backups/ directory exists */
async function ensureBackupsDir(): Promise<void> {
  const dirExists = await exists(BACKUPS_DIR, { baseDir: BaseDirectory.AppData });
  if (!dirExists) {
    await mkdir(BACKUPS_DIR, { baseDir: BaseDirectory.AppData, recursive: true });
  }
}

/** Backup file metadata for the UI */
export interface SavedBackupInfo {
  filename: string;
  created: string; // ISO timestamp from the backup envelope
  sizeKB: number;
}

/** Save a backup bundle to $APPDATA/backups/. Also saves to user-chosen location if exportToo is true. */
export async function saveBackupToAppData(bundle: EncryptedBackupBundle): Promise<string> {
  if (!isTauri()) throw new Error("In-app backups require the desktop app");
  await ensureBackupsDir();
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const filename = `sovereign-tax-backup-${ts}.sovereigntax`;
  const json = JSON.stringify(bundle);
  await writeTextFile(`${BACKUPS_DIR}/${filename}`, json, { baseDir: BaseDirectory.AppData });
  return filename;
}

/** List all saved backups from $APPDATA/backups/, newest first. */
export async function listSavedBackups(): Promise<SavedBackupInfo[]> {
  if (!isTauri()) return [];
  const dirExists = await exists(BACKUPS_DIR, { baseDir: BaseDirectory.AppData });
  if (!dirExists) return [];

  const entries = await readDir(BACKUPS_DIR, { baseDir: BaseDirectory.AppData });
  const backups: SavedBackupInfo[] = [];

  for (const entry of entries) {
    if (!entry.name?.endsWith(".sovereigntax")) continue;
    try {
      const content = await readTextFile(`${BACKUPS_DIR}/${entry.name}`, { baseDir: BaseDirectory.AppData });
      const parsed = JSON.parse(content);
      backups.push({
        filename: entry.name,
        created: parsed.created || "Unknown",
        sizeKB: Math.round(content.length / 1024),
      });
    } catch {
      // Skip unreadable files
      backups.push({
        filename: entry.name,
        created: "Unknown",
        sizeKB: 0,
      });
    }
  }

  // Sort newest first
  backups.sort((a, b) => b.created.localeCompare(a.created));
  return backups;
}

/** Read a saved backup file from $APPDATA/backups/ */
export async function readSavedBackup(filename: string): Promise<string> {
  if (!isTauri()) throw new Error("In-app backups require the desktop app");
  return readTextFile(`${BACKUPS_DIR}/${filename}`, { baseDir: BaseDirectory.AppData });
}

/** Delete a saved backup file from $APPDATA/backups/ */
export async function deleteSavedBackup(filename: string): Promise<void> {
  if (!isTauri()) throw new Error("In-app backups require the desktop app");
  await remove(`${BACKUPS_DIR}/${filename}`, { baseDir: BaseDirectory.AppData });
}

// ---------------------------------------------------------------------------
// Off-computer backup tracking + reminder
//
// In-app backups live in $APPDATA/backups/ — the same folder as the live data,
// so they don't survive losing that folder. We track when the user last saved a
// backup to a location THEY chose (save dialog) and nudge them when it's stale.
// Kept in its own localStorage key, not Preferences: it describes this machine,
// and Preferences are overwritten wholesale by a backup restore.
// ---------------------------------------------------------------------------

const REMINDER_KEY = "sovereign-tax-backup-reminder";
export const BACKUP_REMINDER_DAYS = 30;
export const BACKUP_SNOOZE_DAYS = 7;

export interface BackupReminderState {
  lastExternalBackupAt?: string; // ISO — last backup saved via the save dialog
  snoozedUntil?: string; // ISO — reminder hidden until this time
}

export function loadBackupReminderState(): BackupReminderState {
  try {
    const raw = localStorage.getItem(REMINDER_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function saveBackupReminderState(state: BackupReminderState): void {
  try {
    localStorage.setItem(REMINDER_KEY, JSON.stringify(state));
  } catch {
    // Non-critical
  }
}

/** Record that a backup was just saved to a user-chosen location. Clears any snooze. */
export function recordExternalBackup(now: Date = new Date()): BackupReminderState {
  const next: BackupReminderState = { lastExternalBackupAt: now.toISOString() };
  saveBackupReminderState(next);
  return next;
}

/** Hide the reminder for `days` days. */
export function snoozeBackupReminder(days: number = BACKUP_SNOOZE_DAYS, now: Date = new Date()): BackupReminderState {
  const next: BackupReminderState = {
    ...loadBackupReminderState(),
    snoozedUntil: new Date(now.getTime() + days * 86_400_000).toISOString(),
  };
  saveBackupReminderState(next);
  return next;
}

/** Pure decision: show the reminder when there is data to lose and no off-computer
 *  backup in the last `thresholdDays` days, unless snoozed. Invalid dates count as "never". */
export function shouldShowBackupReminder(
  state: BackupReminderState,
  hasData: boolean,
  now: Date = new Date(),
  thresholdDays: number = BACKUP_REMINDER_DAYS
): boolean {
  if (!hasData) return false;
  const snooze = state.snoozedUntil ? Date.parse(state.snoozedUntil) : NaN;
  if (!isNaN(snooze) && snooze > now.getTime()) return false;
  const last = state.lastExternalBackupAt ? Date.parse(state.lastExternalBackupAt) : NaN;
  if (isNaN(last)) return true;
  return now.getTime() - last > thresholdDays * 86_400_000;
}
