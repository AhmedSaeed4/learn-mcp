import { z } from "zod";
import { WORKING_DAYS_MODES } from "../access/rules";

const IDENTIFIER_RE = /^[^\s\u0000-\u001F\u007F]+$/;

export class ToolInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolInputError";
  }
}

export const tenantEntityIdSchema = z
  .string()
  .trim()
  .min(1, "Identifier cannot be empty.")
  .max(64, "Identifier must be 64 characters or fewer.")
  .regex(
    IDENTIFIER_RE,
    "Identifier cannot contain whitespace or control characters.",
  );

export const workingDaysSchema = z.enum(WORKING_DAYS_MODES);

export const cutoffHourSchema = z
  .number()
  .int("Cutoff hour must be a whole number (0-23).")
  .min(0)
  .max(23);
