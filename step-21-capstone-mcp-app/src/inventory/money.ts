import { ToolInputError } from "../db/queries";
import { canViewPurchasePrices, type InventoryRole } from "../access/rules";

export const QTY_DB_SCALE = 3;
export const PKR_DB_SCALE = 2;

const DECIMAL_RE = /^(-)?(\d+)(?:\.(\d+))?$/;

/**
 * Parses a decimal string or finite number into an exact scaled `bigint` without float arithmetic.
 * Rejects inputs having more than `allowedDecimals` fractional digits when `allowedDecimals < scale`.
 */
export function parseScaledDecimal(
  raw: string | number,
  targetScale: number,
  label: string,
  allowedDecimals: number = targetScale,
): bigint {
  const str =
    typeof raw === "number"
      ? Number.isFinite(raw)
        ? String(raw)
        : ""
      : raw.trim();

  if (!str) {
    throw new ToolInputError(`${label} must be a finite decimal number.`);
  }
  const match = DECIMAL_RE.exec(str);
  if (!match) {
    throw new ToolInputError(
      `${label} "${str}" is not a valid decimal number.`,
    );
  }
  const sign = match[1] ? -1n : 1n;
  const intPart = match[2]!;
  const fracPart = match[3] ?? "";

  const trimmedFrac = fracPart.replace(/0+$/, "");
  if (trimmedFrac.length > allowedDecimals) {
    throw new ToolInputError(
      `${label} allows at most ${allowedDecimals} decimal place(s); got "${str}".`,
    );
  }
  if (fracPart.length > targetScale && trimmedFrac.length > targetScale) {
    throw new ToolInputError(
      `${label} exceeds internal precision (${targetScale} decimals).`,
    );
  }

  const paddedFrac = trimmedFrac.padEnd(targetScale, "0");
  const combined = BigInt(`${intPart}${paddedFrac}`);
  return combined === 0n ? 0n : sign * combined;
}

/** Formats a scaled `bigint` into an exact fixed-scale string (e.g., `"12.50"`). */
export function formatScaledDecimal(
  value: bigint,
  scale: number,
  displayDecimals: number = scale,
): string {
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const factor = 10n ** BigInt(scale);
  const intPart = abs / factor;
  const fracRaw = (abs % factor).toString().padStart(scale, "0");

  if (displayDecimals === 0) {
    return `${negative && abs > 0n ? "-" : ""}${intPart.toString()}`;
  }
  const fracShown =
    displayDecimals >= scale
      ? fracRaw.padEnd(displayDecimals, "0")
      : fracRaw.slice(0, displayDecimals);
  return `${negative && abs > 0n ? "-" : ""}${intPart.toString()}.${fracShown}`;
}

/** Parses an inventory quantity into 3-decimal millis (`bigint`), enforcing per-unit `decimalPlaces`. */
export function parseUnitQuantityMillis(
  raw: string | number,
  decimalPlaces: number,
  label = "Quantity",
): bigint {
  if (!Number.isInteger(decimalPlaces) || decimalPlaces < 0 || decimalPlaces > QTY_DB_SCALE) {
    throw new ToolInputError(`Invalid unit decimal precision: ${decimalPlaces}.`);
  }
  return parseScaledDecimal(raw, QTY_DB_SCALE, label, decimalPlaces);
}

/** Formats 3-decimal millis for Postgres `NUMERIC(14, 3)` binding (`"10.000"`). */
export function formatDbQuantity(qtyMillis: bigint): string {
  return formatScaledDecimal(qtyMillis, QTY_DB_SCALE, QTY_DB_SCALE);
}

/** Formats 3-decimal millis cleanly using the unit's configured `decimalPlaces`. */
export function formatUnitQuantity(
  qtyMillis: bigint,
  decimalPlaces: number,
): number {
  const decimals = Math.max(0, Math.min(QTY_DB_SCALE, decimalPlaces));
  return Number(formatScaledDecimal(qtyMillis, QTY_DB_SCALE, decimals));
}

/** Parses a PKR amount into integer paisa (`bigint`, scale 2). */
export function parsePkrToPaisa(
  raw: string | number,
  label = "PKR amount",
): bigint {
  return parseScaledDecimal(raw, PKR_DB_SCALE, label, PKR_DB_SCALE);
}

/** Formats integer paisa as exact two-decimal DB numeric (`"12500.00"`). */
export function formatDbPkr(paisa: bigint): string {
  return formatScaledDecimal(paisa, PKR_DB_SCALE, PKR_DB_SCALE);
}

/** Converts integer paisa to an exact JS number (safe up to 90 trillion PKR). */
export function paisaToPkrNumber(paisa: bigint): number {
  return Number(formatDbPkr(paisa));
}

/** Formats integer paisa as a human-readable PKR string (e.g. `"PKR 12,500.00"`). */
export function formatDisplayPkr(paisa: bigint): string {
  const pkr = paisaToPkrNumber(paisa);
  return `PKR ${pkr.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

/** Computes exact line total in paisa (`(qtyMillis * unitPricePaisa) / 1000`, half-up). */
export function computeLineTotalPaisa(
  qtyMillis: bigint,
  unitPricePaisa: bigint,
): bigint {
  const raw = qtyMillis * unitPricePaisa;
  if (raw >= 0n) {
    return (raw + 500n) / 1000n;
  }
  return (raw - 500n) / 1000n;
}

/** Returns redacted null for Staff and exact PKR number for Supervisors/Managers. */
export function visiblePkrOrNull(
  role: InventoryRole,
  paisa: bigint | null,
): number | null {
  if (!canViewPurchasePrices(role) || paisa === null) {
    return null;
  }
  return paisaToPkrNumber(paisa);
}

/** Returns role-safe PKR text label (never exposing supplier cost to Staff). */
export function visiblePkrText(
  role: InventoryRole,
  paisa: bigint | null,
): string {
  if (!canViewPurchasePrices(role)) {
    return "[restricted]";
  }
  if (paisa === null) {
    return "[unpriced]";
  }
  return formatDisplayPkr(paisa);
}
