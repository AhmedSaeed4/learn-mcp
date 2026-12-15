import { DEFAULT_CUTOFF_HOUR, DEFAULT_TIMEZONE, type WorkingDaysMode } from "../access/rules";
import { ToolInputError } from "../db/queries";

const DATE_STR_RE = /^\d{4}-\d{2}-\d{2}$/;

const WEEKDAY_INDEX: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

export interface LocalDateTimeParts {
  dateStr: string;
  weekday: number;
  hour: number;
  minute: number;
}

/** Validates an ISO calendar date string (`YYYY-MM-DD`). */
export function assertValidDateStr(dateStr: string, label = "Date"): string {
  const trimmed = dateStr.trim();
  if (!DATE_STR_RE.test(trimmed)) {
    throw new ToolInputError(`${label} must use YYYY-MM-DD format.`);
  }
  const [yStr, mStr, dStr] = trimmed.split("-");
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== m - 1 ||
    dt.getUTCDate() !== d
  ) {
    throw new ToolInputError(`${label} "${trimmed}" is not a valid calendar date.`);
  }
  return trimmed;
}

/** Adds `days` calendar days to a `YYYY-MM-DD` string in pure UTC date math. */
export function addDaysToDateStr(dateStr: string, days: number): string {
  const validated = assertValidDateStr(dateStr);
  const [yStr, mStr, dStr] = validated.split("-");
  const dt = new Date(Date.UTC(Number(yStr), Number(mStr) - 1, Number(dStr) + days));
  const year = dt.getUTCFullYear().toString().padStart(4, "0");
  const month = (dt.getUTCMonth() + 1).toString().padStart(2, "0");
  const day = dt.getUTCDate().toString().padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/** Extracts calendar date, weekday (0=Sun..6=Sat), and 24-hour local time in `timezone`. */
export function getLocalDateTimeParts(
  utcMs: number,
  timezone = DEFAULT_TIMEZONE,
): LocalDateTimeParts {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const parts = formatter.formatToParts(new Date(utcMs));
  const map = new Map<string, string>();
  for (const part of parts) {
    if (part.type !== "literal") {
      map.set(part.type, part.value);
    }
  }
  const year = map.get("year") ?? "1970";
  const month = map.get("month") ?? "01";
  const day = map.get("day") ?? "01";
  const weekdayStr = map.get("weekday") ?? "Mon";
  const hour = Number(map.get("hour") ?? "0") % 24;
  const minute = Number(map.get("minute") ?? "0");
  return {
    dateStr: `${year}-${month}-${day}`,
    weekday: WEEKDAY_INDEX[weekdayStr] ?? 1,
    hour,
    minute,
  };
}

/**
 * Converts a local wall-clock date + whole hour in `timezone` into exact UTC milliseconds.
 * Converges within 2 iterations for any standard IANA timezone.
 */
export function localDateHourToUtcMs(
  dateStr: string,
  hour: number,
  timezone = DEFAULT_TIMEZONE,
): number {
  const validDate = assertValidDateStr(dateStr);
  const [yStr, mStr, dStr] = validDate.split("-");
  const targetUtcPretend = Date.UTC(
    Number(yStr),
    Number(mStr) - 1,
    Number(dStr),
    hour,
    0,
    0,
    0,
  );
  let guess = targetUtcPretend;
  for (let i = 0; i < 3; i++) {
    const actual = getLocalDateTimeParts(guess, timezone);
    const [ay, am, ad] = actual.dateStr.split("-").map(Number);
    const actualPretend = Date.UTC(ay!, am! - 1, ad!, actual.hour, actual.minute, 0, 0);
    const diff = targetUtcPretend - actualPretend;
    if (diff === 0) {
      return guess;
    }
    guess += diff;
  }
  return guess;
}

/** Checks whether `dateStr` is a configured working day in `timezone`. */
export function isWorkingDay(
  dateStr: string,
  timezone: string,
  workingDays: WorkingDaysMode,
  holidays: ReadonlySet<string>,
): boolean {
  const validDate = assertValidDateStr(dateStr);
  if (holidays.has(validDate)) {
    return false;
  }
  const midDayUtc = localDateHourToUtcMs(validDate, 12, timezone);
  const { weekday } = getLocalDateTimeParts(midDayUtc, timezone);
  if (weekday === 0) {
    return false; // Sunday is non-working in both modes.
  }
  if (workingDays === "mon-fri" && weekday === 6) {
    return false;
  }
  return true;
}

/**
 * Computes transfer expected arrival / missing-receipt cutoff (Decision 4):
 * - Default cutoff is the next working day after dispatch at `cutoffHour` (default 18:00 `Asia/Karachi`),
 *   skipping non-working days (Sundays, or Sat+Sun in `mon-fri`) and configured `company_holidays`.
 * - If an agreed later date (`YYYY-MM-DD`) is provided, it must be strictly later than the default
 *   next-working-day cutoff and shifts the expected cutoff to that date's `cutoffHour`.
 */
export function computeTransferExpectedArrival(input: {
  dispatchedAtMs: number;
  timezone?: string;
  workingDays?: WorkingDaysMode;
  cutoffHour?: number;
  holidayDates?: Iterable<string>;
  agreedArrivalDate?: string | null;
}): {
  defaultCutoffUtcMs: number;
  expectedArrivalAtUtcMs: number;
  agreedLaterArrival: boolean;
} {
  const timezone = input.timezone ?? DEFAULT_TIMEZONE;
  const workingDays = input.workingDays ?? "mon-sat";
  const cutoffHour = input.cutoffHour ?? DEFAULT_CUTOFF_HOUR;
  const holidays = new Set(input.holidayDates ?? []);

  const dispatchLocal = getLocalDateTimeParts(input.dispatchedAtMs, timezone);
  let candidateDate = addDaysToDateStr(dispatchLocal.dateStr, 1);
  for (let i = 0; i < 60; i++) {
    if (isWorkingDay(candidateDate, timezone, workingDays, holidays)) {
      break;
    }
    candidateDate = addDaysToDateStr(candidateDate, 1);
  }
  const defaultCutoffUtcMs = localDateHourToUtcMs(
    candidateDate,
    cutoffHour,
    timezone,
  );

  if (input.agreedArrivalDate) {
    const agreedDate = assertValidDateStr(
      input.agreedArrivalDate,
      "Agreed arrival date",
    );
    const agreedUtcMs = localDateHourToUtcMs(agreedDate, cutoffHour, timezone);
    if (agreedUtcMs <= defaultCutoffUtcMs) {
      throw new ToolInputError(
        `Agreed later arrival date (${agreedDate}) must be later than the default next-working-day cutoff (${candidateDate} ${String(cutoffHour).padStart(2, "0")}:00 ${timezone}).`,
      );
    }
    return {
      defaultCutoffUtcMs,
      expectedArrivalAtUtcMs: agreedUtcMs,
      agreedLaterArrival: true,
    };
  }

  return {
    defaultCutoffUtcMs,
    expectedArrivalAtUtcMs: defaultCutoffUtcMs,
    agreedLaterArrival: false,
  };
}

/** Transfers flag missing receipt after `expected_arrival_at` while still open. */
export function isTransferOverdue(input: {
  status: string;
  expectedArrivalAtMs: number;
  nowMs?: number;
}): boolean {
  if (input.status !== "in_transit" && input.status !== "partially_received") {
    return false;
  }
  const nowMs = input.nowMs ?? Date.now();
  return nowMs > input.expectedArrivalAtMs;
}

/** Supplier POs track delivery against their agreed due date (`YYYY-MM-DD`). */
export function isPurchaseOrderOverdue(input: {
  status: string;
  dueDateStr: string;
  timezone?: string;
  nowMs?: number;
}): boolean {
  if (input.status !== "approved" && input.status !== "partially_received") {
    return false;
  }
  const timezone = input.timezone ?? DEFAULT_TIMEZONE;
  const nowMs = input.nowMs ?? Date.now();
  const todayLocal = getLocalDateTimeParts(nowMs, timezone).dateStr;
  return todayLocal > input.dueDateStr;
}
