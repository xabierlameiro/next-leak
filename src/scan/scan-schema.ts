import * as z from "zod/mini";
import "../zod-messages.js";
import type { Parser } from "../parser.js";
import type { ScanReport } from "./scan.js";

const finding = z.looseObject({
  rule: z.string(),
  file: z.string(),
  line: z.int(),
  column: z.int(),
  routes: z.array(z.string()),
  command: z.string(),
  note: z.optional(z.string()),
});

const scanSchema = z.looseObject({
  schemaVersion: z.literal(1),
  appDir: z.string(),
  rules: z.array(z.string()),
  findings: z.array(finding),
  candidates: z.optional(z.array(finding)),
  notParsed: z.array(z.looseObject({ file: z.string(), line: z.int(), message: z.string() })),
  skipped: z.array(z.looseObject({ rule: z.string(), reason: z.string() })),
  elapsedMs: z.number(),
  coveredChanged: z.optional(z.boolean()),
}) as unknown as Parser<ScanReport>;

/** Reads a `next-leak scan --json` document, throwing with zod's message when a field is missing. */
export function parseScanReport(value: unknown): ScanReport {
  return scanSchema.parse(value);
}
