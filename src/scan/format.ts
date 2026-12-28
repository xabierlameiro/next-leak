import { terminalSafe } from "../terminal-text.js";
import type { Finding, ScanReport } from "./scan.js";
import { RULES, type ScanRule } from "./rules.js";

const ruleOf = (id: string): ScanRule | undefined => RULES.find((rule) => rule.id === id);

function findingLines(finding: Finding): string[] {
  const rule = ruleOf(finding.rule);
  const lines = [`possible retention in ${terminalSafe(finding.file)}:${finding.line} (rule ${finding.rule})`];
  if (rule !== undefined) {
    lines.push(`  why: ${rule.reason}`, `  fix: ${rule.fix}`);
  }
  if (finding.note !== undefined) lines.push(`  note: ${terminalSafe(finding.note)}`);
  if (finding.routes.length > 3) lines.push(`  ${finding.routes.length} routes reach this file`);
  lines.push(`  confirm: ${terminalSafe(finding.command)}`);
  return lines;
}

function candidateLines(candidates: Finding[]): string[] {
  const out = ["", "candidates (not measured)"];
  if (candidates.length === 0) out.push("  none");
  for (const finding of candidates) out.push(...findingLines(finding).map((line) => `  ${line}`));
  return out;
}

function tailLines(report: ScanReport): string[] {
  const out: string[] = [];
  if (report.notParsed.length > 0) {
    out.push("", "not parsed (the rest was scanned):");
    for (const entry of report.notParsed) out.push(`  ${terminalSafe(entry.file)}:${entry.line} ${terminalSafe(entry.message)}`);
  }
  if (report.skipped.length > 0) {
    out.push("", "rules skipped:");
    for (const entry of report.skipped) out.push(`  ${entry.rule}: ${entry.reason}`);
  }
  out.push("", `scanned in ${report.elapsedMs} ms`);
  return out;
}

function mainLines(report: ScanReport, appPath: string): string[] {
  if (report.findings.length === 0) {
    return [
      `none of the ${report.rules.length} active rules applies; this does not rule out leaks`,
      `to measure the app: npx next-leak ${terminalSafe(appPath)}`,
    ];
  }
  const out: string[] = [];
  for (const finding of report.findings) out.push(...findingLines(finding), "");
  out.pop();
  return out;
}

export function formatScan(report: ScanReport, view: { discoveredAs: string | null; appPath: string }): string {
  const out: string[] = [];
  if (view.discoveredAs !== null) out.push(`scanning the Next.js app at ${terminalSafe(view.discoveredAs)}`, "");
  out.push(...mainLines(report, view.appPath));
  if (report.candidates !== undefined) out.push(...candidateLines(report.candidates));
  out.push(...tailLines(report));
  return out.join("\n");
}

function statusLabel(rule: ScanRule): string {
  if (rule.status === "active") return "  [active]";
  const pending = rule.measuredCase === null || rule.measuredCase.synthetic;
  return `  [candidate: ${pending ? "pending measurement, " : ""}never applied by default]`;
}

/** Every rule with every field; candidates say whether a real measurement is pending. */
export function formatRules(rules: ScanRule[] = RULES): string {
  return rules
    .map((rule) => {
      const lines = [
        `${rule.id}${statusLabel(rule)}`,
        `  title: ${rule.title}`,
        `  pattern: ${rule.pattern}`,
        `  reason: ${rule.reason}`,
      ];
      if (rule.measuredCase === null) {
        lines.push("  measured case: none yet");
      } else {
        lines.push(
          `  measured case${rule.measuredCase.synthetic ? " (SYNTHETIC)" : ""}: ${rule.measuredCase.where}`,
          `    figures: ${rule.measuredCase.figures}`,
          `    after the fix: ${rule.measuredCase.afterFix}`
        );
      }
      lines.push("  false positives:", ...rule.falsePositives.map((entry) => `    - ${entry}`), `  fix: ${rule.fix}`);
      return lines.join("\n");
    })
    .join("\n\n");
}
