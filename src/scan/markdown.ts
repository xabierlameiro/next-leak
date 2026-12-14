import type { Finding, ScanReport } from "./scan.js";

/** Text inside a line of Markdown: no newline, and no backtick to open a code span. */
const plain = (value: string): string => value.replaceAll(/\s+/g, " ").replaceAll("`", "'");

export const SCAN_SECTION_TITLE = "Static scan (not measured)";

function findingLine(finding: Finding): string {
  const place = `possible retention in ${plain(finding.file)}:${finding.line} (rule ${finding.rule})`;
  return `- ${place}. To measure it: \`${plain(finding.command)}\``;
}

/**
 * The scan as a section of the pull request comment or job summary, after the
 * measured verdicts. Empty when the scan was given the changed files and none
 * of them is one it covers: then there is nothing to say.
 */
export function formatScanMarkdown(report: ScanReport): string {
  if (report.coveredChanged === false) return "";
  const intro =
    "Read from the source of the files this pull request changes. The app was not started: these are patterns, not measurements, and they do not change any verdict above.";
  const body =
    report.findings.length === 0
      ? [`None of the ${report.rules.length} active rules applies to the changed files. This does not rule out a memory problem.`]
      : report.findings.map(findingLine);
  return [`### ${SCAN_SECTION_TITLE}`, "", intro, "", ...body, ""].join("\n");
}
