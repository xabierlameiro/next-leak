/**
 * The pull requests a bisect's answer points at.
 *
 * Next.js lands every change as a squashed pull request whose subject ends in
 * its number: "[lts-active] Revert "Turbopack: loader change invalidation
 * (#95732)" (#100438)". Between two adjacent releases that is a list short
 * enough to read; between two release lines it can run to hundreds, so the
 * count is given with the list.
 */

export type CandidatePr = { number: number; title: string; url: string };

export type CandidateList =
  | { ok: true; prs: CandidatePr[]; totalCommits: number; listedCommits: number }
  | { ok: false; reason: string };

/** The pull request a commit subject names at its end, or null. */
export function pullRequestOf(subject: string): { number: number; title: string } | null {
  // Read from the end without a backtracking pattern: subjects are arbitrary
  // text, and the number is the last "(#digits)" before the end.
  const trimmed = subject.trimEnd();
  const open = trimmed.lastIndexOf("(#");
  const digits = open === -1 ? "" : trimmed.slice(open + 2, -1);
  if (trimmed.endsWith(")") && /^\d+$/.test(digits)) {
    return { number: Number(digits), title: trimmed.slice(0, open).trimEnd() };
  }
  const merged = /^Merge pull request #(\d+) from \S+/.exec(subject);
  if (merged?.[1] !== undefined) {
    return { number: Number(merged[1]), title: subject };
  }
  return null;
}

/** One entry per pull request, in the order the commits came, from their subjects. */
export function pullRequestsFrom(subjects: readonly string[]): CandidatePr[] {
  const seen = new Set<number>();
  const prs: CandidatePr[] = [];
  for (const subject of subjects) {
    const pr = pullRequestOf(subject);
    if (pr === null || seen.has(pr.number)) {
      continue;
    }
    seen.add(pr.number);
    prs.push({ ...pr, url: `https://github.com/vercel/next.js/pull/${pr.number}` });
  }
  return prs;
}

export type CompareFetch = (url: string, init: RequestInit) => Promise<Response>;

type CompareResponse = {
  total_commits?: number;
  commits?: Array<{ commit?: { message?: string } }>;
};

/**
 * Lists the pull requests between two Next.js releases from GitHub's compare
 * API. Never throws: a list that cannot be fetched (offline, rate-limited,
 * tags missing) is a reason next to the compare link, not a failed bisect.
 * `GITHUB_TOKEN`, when set, lifts the anonymous limit of 60 requests an hour.
 */
export async function candidatePullRequests(
  good: string,
  bad: string,
  fetchImpl: CompareFetch = fetch,
  token: string | undefined = process.env["GITHUB_TOKEN"]
): Promise<CandidateList> {
  const url = `https://api.github.com/repos/vercel/next.js/compare/v${good}...v${bad}`;
  try {
    const response = await fetchImpl(url, {
      headers: {
        accept: "application/vnd.github+json",
        ...(token !== undefined && token !== "" && { authorization: `Bearer ${token}` }),
      },
    });
    if (!response.ok) {
      return {
        ok: false,
        reason:
          response.status === 403 || response.status === 429
            ? `GitHub refused the request (${response.status}), likely its rate limit — set GITHUB_TOKEN to lift it`
            : `GitHub answered ${response.status} for v${good}...v${bad}`,
      };
    }
    const body = (await response.json()) as CompareResponse;
    const subjects = (body.commits ?? []).map((entry) => (entry.commit?.message ?? "").split("\n")[0] ?? "");
    return {
      ok: true,
      prs: pullRequestsFrom(subjects),
      totalCommits: body.total_commits ?? subjects.length,
      listedCommits: subjects.length,
    };
  } catch (cause) {
    return { ok: false, reason: `could not reach GitHub: ${cause instanceof Error ? cause.message : String(cause)}` };
  }
}
