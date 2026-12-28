import { identifierName, isNode, stringValue, type Node } from "./ast.js";
import { axiosBindings, isAxiosCreate } from "./matchers.js";

/** A parsed module and the files its specifiers mean. */
export type AxiosModule = { program: Node; resolvedTo: ReadonlyMap<string, string> };
type Modules = ReadonlyMap<string, AxiosModule>;
/** For each file, the names it exports that are axios or an instance of it. */
type Exported = ReadonlyMap<string, ReadonlySet<string>>;

const NONE: ReadonlySet<string> = new Set();

const bodyOf = (program: Node): Node[] => ((program.program as Node | undefined)?.body as Node[] | undefined) ?? [];
const specifiersOf = (statement: Node): Node[] => (statement.specifiers as Node[] | undefined) ?? [];
const nameOf = (node: unknown): string | null => identifierName(node) ?? stringValue(node);

/** The name a specifier takes from the other module: `default`, or the one before `as`. */
function takenName(specifier: Node): string | null {
  if (specifier.type === "ImportDefaultSpecifier") return "default";
  if (specifier.type === "ImportSpecifier") return nameOf(specifier.imported);
  return specifier.type === "ExportSpecifier" ? nameOf(specifier.local) : null;
}

/** What the module a statement names exports as axios; nothing for a package. */
function exportsBehind(statement: Node, module: AxiosModule, exported: Exported): ReadonlySet<string> {
  return exported.get(module.resolvedTo.get(stringValue(statement.source) ?? "") ?? "") ?? NONE;
}

function importedNames(module: AxiosModule, exported: Exported): Set<string> {
  const names = new Set<string>();
  for (const statement of bodyOf(module.program)) {
    if (statement.type !== "ImportDeclaration") continue;
    const from = exportsBehind(statement, module, exported);
    for (const specifier of specifiersOf(statement)) {
      const local = identifierName(specifier.local);
      if (local !== null && from.has(takenName(specifier) ?? "")) names.add(local);
    }
  }
  return names;
}

/** The names one `export` statement gives to axios, given the module's own names for it. */
function namesExportedBy(statement: Node, module: AxiosModule, local: ReadonlySet<string>, exported: Exported): string[] {
  if (statement.type === "ExportDefaultDeclaration") {
    const value = statement.declaration as Node;
    return local.has(identifierName(value) ?? "") || isAxiosCreate(value, local) ? ["default"] : [];
  }
  if (statement.type === "ExportAllDeclaration") {
    return [...exportsBehind(statement, module, exported)].filter((name) => name !== "default");
  }
  if (statement.type !== "ExportNamedDeclaration") return [];
  const from = isNode(statement.source) ? exportsBehind(statement, module, exported) : local;
  const listed = specifiersOf(statement)
    .filter((specifier) => from.has(takenName(specifier) ?? ""))
    .map((specifier) => nameOf(specifier.exported));
  const declaration = statement.declaration as Node | null | undefined;
  const declared = ((declaration?.declarations as Node[] | undefined) ?? [])
    .map((item) => identifierName(item.id))
    .filter((name) => name !== null && local.has(name));
  return [...listed, ...declared].filter((name) => name !== null);
}

const importsAxios = (module: AxiosModule): boolean =>
  bodyOf(module.program).some((statement) => statement.type === "ImportDeclaration" && stringValue(statement.source) === "axios");

function importersOf(modules: Modules): Map<string, string[]> {
  const importers = new Map<string, string[]>();
  for (const [file, module] of modules) {
    for (const target of new Set(module.resolvedTo.values())) {
      const known = importers.get(target);
      if (known === undefined) importers.set(target, [file]);
      else known.push(file);
    }
  }
  return importers;
}

/**
 * Follows axios outwards from the modules that import it. A module is looked at
 * again only when one it imports exports a new name, so modules that import one
 * another settle, and an app without axios costs nothing.
 */
function exportedAxiosNames(modules: Modules): Exported {
  const exported = new Map<string, ReadonlySet<string>>();
  const pending = new Set([...modules].filter(([, module]) => importsAxios(module)).map(([file]) => file));
  if (pending.size === 0) return exported;
  const importers = importersOf(modules);
  // A Set yields what is added while it is walked, and what was deleted and added again.
  for (const file of pending) {
    pending.delete(file);
    const module = modules.get(file) as AxiosModule;
    const local = axiosBindings(module.program, importedNames(module, exported));
    const names = new Set(bodyOf(module.program).flatMap((statement) => namesExportedBy(statement, module, local, exported)));
    if (names.size === (exported.get(file)?.size ?? 0)) continue;
    exported.set(file, names);
    for (const importer of importers.get(file) ?? []) pending.add(importer);
  }
  return exported;
}

/** Local names of `file` that a local module exports as axios or an instance of it. */
export function importedAxiosNames(file: string, modules: Modules): Set<string> {
  const module = modules.get(file);
  return module === undefined ? new Set() : importedNames(module, exportedAxiosNames(modules));
}
