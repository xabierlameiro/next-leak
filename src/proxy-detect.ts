import { access, readFile } from "node:fs/promises";
import path from "node:path";
import * as z from "zod/mini";
import "./zod-messages.js";

/**
 * The app's `proxy.ts` (`middleware.ts` before Next 16): code that runs before
 * every route its matcher covers, so what it retains shows on all of them.
 */
export type ProxyInfo = {
  /** Where it runs. Null on `next dev`, where only the source file is known. */
  runtime: "nodejs" | "edge" | null;
  /** The matchers as written in the app; empty when it matches everything or is unknown. */
  matchers: string[];
};

const matchersSchema = z.optional(z.array(z.looseObject({ originalSource: z.optional(z.string()) })));

/** `.next/server/functions-config-manifest.json`: a proxy on the Node.js runtime. */
const functionsConfigSchema = z.looseObject({
  functions: z.record(z.string(), z.looseObject({ runtime: z.optional(z.string()), matchers: matchersSchema })),
});

/** `.next/server/middleware-manifest.json`: a middleware on the edge runtime. */
const middlewareManifestSchema = z.looseObject({
  middleware: z.record(z.string(), z.looseObject({ matchers: matchersSchema })),
});

type ReadText = (file: string) => Promise<string>;

async function readJson(file: string, read: ReadText): Promise<unknown> {
  try {
    return JSON.parse(await read(file));
  } catch {
    return null;
  }
}

const sourcesOf = (matchers: z.infer<typeof matchersSchema>): string[] =>
  (matchers ?? []).flatMap((matcher) => (matcher.originalSource === undefined ? [] : [matcher.originalSource]));

/** The proxy of a built app, from the build's manifests. Null when it has none. */
export async function detectBuiltProxy(
  appDir: string,
  read: ReadText = (file) => readFile(file, "utf8")
): Promise<ProxyInfo | null> {
  const serverDir = path.join(appDir, ".next", "server");
  const functions = functionsConfigSchema.safeParse(await readJson(path.join(serverDir, "functions-config-manifest.json"), read));
  const onNode = functions.success ? functions.data.functions["/_middleware"] : undefined;
  if (onNode !== undefined) {
    return { runtime: "nodejs", matchers: sourcesOf(onNode.matchers) };
  }
  const manifest = middlewareManifestSchema.safeParse(await readJson(path.join(serverDir, "middleware-manifest.json"), read));
  const onEdge = manifest.success ? Object.values(manifest.data.middleware)[0] : undefined;
  return onEdge === undefined ? null : { runtime: "edge", matchers: sourcesOf(onEdge.matchers) };
}

const PROXY_FILES = ["proxy", "middleware"].flatMap((name) => ["ts", "js", "mjs"].map((extension) => `${name}.${extension}`));

/** The proxy of an app measured on `next dev`: nothing is built, so only the file says so. */
export async function detectSourceProxy(
  appDir: string,
  exists: (file: string) => Promise<boolean> = async (file) => access(file).then(() => true, () => false)
): Promise<ProxyInfo | null> {
  for (const base of [appDir, path.join(appDir, "src")]) {
    for (const file of PROXY_FILES) {
      if (await exists(path.join(base, file))) {
        return { runtime: null, matchers: [] };
      }
    }
  }
  return null;
}
