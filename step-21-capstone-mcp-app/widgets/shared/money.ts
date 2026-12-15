/**
 * Browser-safe exact BigInt quantity and PKR paisa helpers mirroring `src/inventory/money.ts`.
 * Avoids IEEE-754 floating-point drift (e.g. `0.5 * 2.01 -> 1.01`, exact PKR 50,000.00 boundaries).
 */

export const QTY_DB_SCALE = 3;
export const PKR_DB_SCALE = 2;

const DECIMAL_RE = /^(-)?(\d+)(?:\.(\d+))?$/;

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
    throw new Error(`${label} must be a finite decimal number.`);
  }
  const match = DECIMAL_RE.exec(str);
  if (!match) {
    throw new Error(`${label} "${str}" is not a valid decimal number.`);
  }
  const sign = match[1] ? -1n : 1n;
  const intPart = match[2]!;
  const fracPart = match[3] ?? "";

  const trimmedFrac = fracPart.replace(/0+$/, "");
  if (trimmedFrac.length > allowedDecimals) {
    throw new Error(
      `${label} allows at most ${allowedDecimals} decimal place(s); got "${str}".`,
    );
  }
  if (fracPart.length > targetScale && trimmedFrac.length > targetScale) {
    throw new Error(
      `${label} exceeds internal precision (${targetScale} decimals).`,
    );
  }

  const paddedFrac = trimmedFrac.padEnd(targetScale, "0");
  const combined = BigInt(`${intPart}${paddedFrac}`);
  return combined === 0n ? 0n : sign * combined;
}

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

export function parseUnitQuantityMillis(
  raw: string | number,
  decimalPlaces: number,
  label = "Quantity",
): bigint {
  if (!Number.isInteger(decimalPlaces) || decimalPlaces < 0 || decimalPlaces > QTY_DB_SCALE) {
    throw new Error(`Invalid unit decimal precision: ${decimalPlaces}.`);
  }
  return parseScaledDecimal(raw, QTY_DB_SCALE, label, decimalPlaces);
}

export function parsePkrToPaisa(
  raw: string | number,
  label = "PKR amount",
): bigint {
  return parseScaledDecimal(raw, PKR_DB_SCALE, label, PKR_DB_SCALE);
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

export function formatPaisaAsDisplayPkr(paisa: bigint): string {
  const negative = paisa < 0n;
  const abs = negative ? -paisa : paisa;
  const intPart = abs / 100n;
  const fracPart = (abs % 100n).toString().padStart(2, "0");
  const grouped = intPart.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${negative && abs > 0n ? "-" : ""}PKR ${grouped}.${fracPart}`;
}
