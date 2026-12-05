import { describe, it, expect, beforeEach, vi } from "vitest";

const store: Record<string, string> = {};
vi.stubGlobal("localStorage", {
  getItem: (k: string) => store[k] ?? null,
  setItem: (k: string, v: string) => { store[k] = v; },
  removeItem: (k: string) => { delete store[k]; },
});

import {
  shouldShowBackupReminder,
  recordExternalBackup,
  snoozeBackupReminder,
  loadBackupReminderState,
  BACKUP_REMINDER_DAYS,
} from "../backup";

const DAY = 86_400_000;
const now = new Date("2026-12-05T12:00:00Z");
const daysAgo = (d: number) => new Date(now.getTime() - d * DAY).toISOString();

beforeEach(() => { for (const k of Object.keys(store)) delete store[k]; });

describe("shouldShowBackupReminder", () => {
  it("never shows when there is no data to lose", () => {
    expect(shouldShowBackupReminder({}, false, now)).toBe(false);
  });

  it("shows when data exists and no external backup was ever saved", () => {
    expect(shouldShowBackupReminder({}, true, now)).toBe(true);
  });

  it("hides within the threshold and shows once it is exceeded", () => {
    expect(shouldShowBackupReminder({ lastExternalBackupAt: daysAgo(BACKUP_REMINDER_DAYS - 1) }, true, now)).toBe(false);
    expect(shouldShowBackupReminder({ lastExternalBackupAt: daysAgo(BACKUP_REMINDER_DAYS + 1) }, true, now)).toBe(true);
  });

  it("respects an active snooze and resumes after it expires", () => {
    const future = new Date(now.getTime() + DAY).toISOString();
    expect(shouldShowBackupReminder({ snoozedUntil: future }, true, now)).toBe(false);
    expect(shouldShowBackupReminder({ snoozedUntil: daysAgo(1) }, true, now)).toBe(true);
  });

  it("treats invalid dates as never backed up / not snoozed", () => {
    expect(shouldShowBackupReminder({ lastExternalBackupAt: "garbage", snoozedUntil: "nope" }, true, now)).toBe(true);
  });
});

describe("backup reminder persistence", () => {
  it("recordExternalBackup stores the time and clears any snooze", () => {
    snoozeBackupReminder(7, now);
    expect(loadBackupReminderState().snoozedUntil).toBeDefined();
    recordExternalBackup(now);
    const s = loadBackupReminderState();
    expect(s.lastExternalBackupAt).toBe(now.toISOString());
    expect(s.snoozedUntil).toBeUndefined();
    expect(shouldShowBackupReminder(s, true, now)).toBe(false);
  });

  it("snooze keeps the last backup date and hides the reminder for 7 days", () => {
    recordExternalBackup(new Date(now.getTime() - 40 * DAY));
    const s = snoozeBackupReminder(7, now);
    expect(s.lastExternalBackupAt).toBe(daysAgo(40));
    expect(shouldShowBackupReminder(s, true, new Date(now.getTime() + 6 * DAY))).toBe(false);
    expect(shouldShowBackupReminder(s, true, new Date(now.getTime() + 8 * DAY))).toBe(true);
  });

  it("returns empty state for corrupt storage", () => {
    store["sovereign-tax-backup-reminder"] = "{bad";
    expect(loadBackupReminderState()).toEqual({});
  });
});
