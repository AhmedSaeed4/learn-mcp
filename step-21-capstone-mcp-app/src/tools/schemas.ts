import { z } from "zod";
import { assertValidDateStr } from "../inventory/calendar";
import { argsHashFor } from "../security/confirmations";

const CODE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{1,31}$/;
const SKU_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{1,47}$/;

export const warehouseCodeSchema = z
  .string()
  .trim()
  .min(2, "Warehouse code must be at least 2 characters.")
  .max(32, "Warehouse code must be 32 characters or fewer.")
  .regex(
    CODE_RE,
    "Warehouse code may contain only letters, numbers, hyphens, and underscores.",
  )
  .transform((v) => v.toUpperCase());

export const entityCodeSchema = z
  .string()
  .trim()
  .min(2, "Code must be at least 2 characters.")
  .max(32, "Code must be 32 characters or fewer.")
  .regex(
    CODE_RE,
    "Code may contain only letters, numbers, hyphens, and underscores.",
  )
  .transform((v) => v.toUpperCase());

export const skuSchema = z
  .string()
  .trim()
  .min(2, "SKU must be at least 2 characters.")
  .max(48, "SKU must be 48 characters or fewer.")
  .regex(
    SKU_RE,
    "SKU may contain only letters, numbers, dots, hyphens, and underscores.",
  )
  .transform((v) => v.toUpperCase());

export const referenceCodeSchema = z
  .string()
  .trim()
  .min(2, "Reference code must be at least 2 characters.")
  .max(64, "Reference code must be 64 characters or fewer.");

export const idempotencyKeySchema = z
  .string()
  .trim()
  .min(4, "idempotencyKey must be at least 4 characters.")
  .max(96, "idempotencyKey must be 96 characters or fewer.")
  .regex(
    /^[A-Za-z0-9:._-]+$/,
    "idempotencyKey may contain only letters, numbers, ':', '.', '_', and '-'.",
  );

export const isoDateSchema = z
  .string()
  .trim()
  .refine(
    (val) => {
      try {
        assertValidDateStr(val);
        return true;
      } catch {
        return false;
      }
    },
    { message: "Date must be a valid calendar date in YYYY-MM-DD format." },
  );

export const reasonTextSchema = z
  .string()
  .trim()
  .min(3, "Reason must be at least 3 characters.")
  .max(240, "Reason must be 240 characters or fewer.");

export async function fingerprintPayload(payload: unknown): Promise<string> {
  return argsHashFor(payload);
}
