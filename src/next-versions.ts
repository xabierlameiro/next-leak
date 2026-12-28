import semver from "semver";

/** The npm registry document for `next`, abbreviated: only what a bisect reads. */
export type RegistryDocument = { versions: Record<string, unknown> };

export type VersionRange = { good: string; bad: string };

/** "16.4.2..16.4.3" → its two ends, or an error message. */
export function parseRange(
  text: string,
  product = "Next.js",
  example = "16.4.2..16.4.3"
): VersionRange | string {
  const parts = text.split("..");
  const [from, to] = parts;
  if (parts.length !== 2 || from === undefined || to === undefined) {
    return `"${text}" is not a range — write it as <good>..<bad>, e.g. ${example}`;
  }
  // As the registry writes them: `v16.4.2` is valid to semver and no version there.
  const good = semver.valid(from);
  const bad = semver.valid(to);
  if (good === null || bad === null) {
    return `"${text}" needs two exact ${product} versions, e.g. ${example}`;
  }
  if (!semver.lt(good, bad)) {
    return `the good end (${good}) has to come before the bad end (${bad})`;
  }
  return { good, bad };
}

/**
 * The versions a bisect may measure: strictly after the good end, up to and
 * including the bad end, in semver order.
 *
 * Prereleases are left out unless asked for. When they are, only canaries
 * count — not betas, release candidates or experimental builds — because the
 * canary line is the one that moves daily (62 in 16.5) and the one a fix or a
 * regression lands in first.
 */
export function versionsBetween(
  registry: RegistryDocument,
  range: VersionRange,
  options: { canary: boolean }
): string[] {
  return Object.keys(registry.versions)
    .filter((version) => semver.valid(version) !== null)
    .filter((version) => {
      const prerelease = semver.prerelease(version);
      if (prerelease === null) {
        return true;
      }
      return options.canary && prerelease[0] === "canary";
    })
    .filter((version) => semver.gt(version, range.good) && semver.lte(version, range.bad))
    .sort(semver.compare);
}

export type RegistryFetch = (url: string, init: RequestInit) => Promise<Response>;

/** Fetches `next`'s version list from the npm registry. */
export async function fetchNextVersions(fetchImpl: RegistryFetch = fetch): Promise<RegistryDocument> {
  const response = await fetchImpl("https://registry.npmjs.org/next", {
    // The abbreviated document: a few hundred KB instead of tens of MB.
    headers: { accept: "application/vnd.npm.install-v1+json" },
  });
  if (!response.ok) {
    throw new Error(`the npm registry answered ${response.status} for next's versions`);
  }
  const document = (await response.json()) as Partial<RegistryDocument>;
  if (typeof document.versions !== "object" || document.versions === null) {
    throw new Error("the npm registry's answer for next has no version list");
  }
  return { versions: document.versions };
}

/** The GitHub compare view between two Next.js releases. */
export function compareUrl(good: string, bad: string): string {
  return `https://github.com/vercel/next.js/compare/v${good}...v${bad}`;
}

/**
 * The canaries published strictly between two versions, in semver order.
 *
 * Between a backport release and the next minor (16.2.12 and 16.3.0) they are
 * the whole of the minor's development on main, one a day or so; between two
 * adjacent patch releases there are none.
 */
export function canariesBetween(registry: RegistryDocument, lastGood: string, firstBad: string): string[] {
  return versionsBetween(registry, { good: lastGood, bad: firstBad }, { canary: true }).filter(
    (version) => semver.prerelease(version) !== null
  );
}
