const MISSING_FILE = /ENOENT: no such file or directory, \w+ '[^']*[/\\]\.next[/\\]standalone[/\\]([^']+)'/;

/**
 * What a failing route needs when the server could not find one of the app's
 * own files inside the standalone output, or null.
 *
 * Standalone output carries only the files Next's tracing saw the server
 * import. Content read through `fs` at request time is not among them, so an
 * app that runs fine under `next start` fails once it is built standalone.
 * Measured on tailwindcss.com: `/blog/[slug]` answered 404 on all 65
 * prerendered paths and `/feeds/[format]` 500, both with
 * `ENOENT … scandir '….next/standalone/src/blog'` in the server's stderr.
 */
export function explainMissingStandaloneFile(stderr: string): string | null {
  const relative = MISSING_FILE.exec(stderr)?.[1];
  if (relative === undefined || /^(\.next|node_modules)[/\\]/.test(relative)) {
    return null;
  }
  return (
    `the server could not find "${relative}" in the standalone output: the app reads it ` +
    `at request time, and standalone carries only the files the build traced. Add it to ` +
    `"outputFileTracingIncludes" in next.config, rebuild, and measure again.`
  );
}
