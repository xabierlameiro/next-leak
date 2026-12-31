import { parse } from "@babel/parser";
import path from "node:path";

/** The slice of a Babel node the matchers read. Typed loosely on purpose: the AST is untrusted input. */
export type Node = {
  type: string;
  start?: number | null;
  end?: number | null;
  loc?: { start: { line: number; column: number } } | null;
  [key: string]: unknown;
};

export type ParseFailure = { line: number; message: string };
export type ParseResult = { ok: true; program: Node } | { ok: false; failure: ParseFailure };

export const SOURCE_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"] as const;

function attempt(code: string, jsx: boolean): Node {
  return parse(code, {
    sourceType: "unambiguous",
    plugins: jsx ? ["typescript", "jsx"] : ["typescript"],
    errorRecovery: false,
    allowReturnOutsideFunction: true,
  }) as unknown as Node;
}

/** Drops a trailing ` (line:column)` the parser appends to its messages. */
function stripPosition(message: string): string {
  const trimmed = message.trimEnd();
  if (!trimmed.endsWith(")")) return message;
  const open = trimmed.lastIndexOf("(");
  if (open === -1 || !/^\d+:\d+$/.test(trimmed.slice(open + 1, -1))) return message;
  return trimmed.slice(0, open).trimEnd();
}

/** Parses source text. Never executes it, never throws: a failure is a value. */
export function parseSource(code: string, file: string): ParseResult {
  const extension = path.extname(file);
  // `<T>(x) => x` is a generic arrow in .ts and a JSX tag in .tsx, so a .ts
  // file is tried without JSX first and with it second.
  const plain = extension === ".ts" || extension === ".mts" || extension === ".cts";
  try {
    return { ok: true, program: attempt(code, !plain) };
  } catch (error_) {
    if (plain) {
      try {
        return { ok: true, program: attempt(code, true) };
      } catch {
        /* report the first error */
      }
    }
    const error = error_ as { message?: string; loc?: { line?: number }; lineNumber?: number };
    const message = stripPosition(String(error.message ?? "syntax error"));
    return { ok: false, failure: { line: error.loc?.line ?? 1, message } };
  }
}

const SKIPPED_KEYS = new Set(["loc", "start", "end", "extra", "leadingComments", "trailingComments", "innerComments", "range"]);

export function isNode(value: unknown): value is Node {
  return typeof value === "object" && value !== null && typeof (value as { type?: unknown }).type === "string";
}

/** Depth-first walk; `ancestors` runs from the program down to the node's parent. */
export function walk(root: Node, visit: (node: Node, ancestors: Node[]) => void): void {
  const ancestors: Node[] = [];
  const step = (node: Node): void => {
    visit(node, ancestors);
    ancestors.push(node);
    for (const key of Object.keys(node)) {
      if (SKIPPED_KEYS.has(key)) continue;
      const child = node[key];
      if (Array.isArray(child)) {
        for (const item of child) if (isNode(item)) step(item);
      } else if (isNode(child)) {
        step(child);
      }
    }
    ancestors.pop();
  };
  step(root);
}

export function isFunctionNode(node: Node): boolean {
  return (
    node.type === "FunctionDeclaration" ||
    node.type === "FunctionExpression" ||
    node.type === "ArrowFunctionExpression" ||
    node.type === "ObjectMethod" ||
    node.type === "ClassMethod" ||
    node.type === "ClassPrivateMethod"
  );
}

export function insideFunction(ancestors: Node[]): boolean {
  return ancestors.some(isFunctionNode);
}

export function stringValue(node: unknown): string | null {
  if (!isNode(node)) return null;
  if (node.type === "StringLiteral" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral") {
    const quasis = node.quasis as Node[] | undefined;
    const expressions = node.expressions as unknown[] | undefined;
    const cooked = (quasis?.[0]?.value as { cooked?: string } | undefined)?.cooked;
    if (quasis?.length === 1 && expressions?.length === 0 && typeof cooked === "string") return cooked;
  }
  return null;
}

/** `a.b` as a name when the property is a plain identifier or a string literal. */
export function propertyName(member: Node): string | null {
  const property = member.property as Node | undefined;
  if (property === undefined) return null;
  if (member.computed !== true && property.type === "Identifier") return property.name as string;
  return stringValue(property);
}

export function identifierName(node: unknown): string | null {
  return isNode(node) && node.type === "Identifier" ? (node.name as string) : null;
}

export function lineOf(node: Node): number {
  return node.loc?.start.line ?? 1;
}

export function columnOf(node: Node): number {
  return (node.loc?.start.column ?? 0) + 1;
}

/** The value under `true as const` or `true satisfies boolean`. */
export function withoutTypes(node: Node): Node {
  let value = node;
  while (/^TS\w+Expression$/.test(value.type) && isNode(value.expression)) value = value.expression;
  return value;
}

/** Whether an object literal anywhere in the file sets `name` to exactly `value`. Comments and strings do not count. */
export function setsBoolean(program: Node, name: string, value: boolean): boolean {
  let found = false;
  walk(program, (node) => {
    if (node.type !== "ObjectProperty" || (identifierName(node.key) ?? stringValue(node.key)) !== name) return;
    const set = withoutTypes(node.value as Node);
    if (set.type === "BooleanLiteral" && set.value === value) found = true;
  });
  return found;
}

const IMPORT_DECLARATIONS = new Set(["ImportDeclaration", "ExportAllDeclaration", "ExportNamedDeclaration", "ImportExpression"]);

function isRequireOrImportCall(node: Node): boolean {
  if (node.type !== "CallExpression") return false;
  const callee = node.callee as Node;
  const args = node.arguments as unknown[];
  const isRequire = callee.type === "Identifier" && callee.name === "require";
  return (isRequire || callee.type === "Import") && args.length >= 1;
}

/** `import type`, or an import whose every name is a type: erased by the compiler, never loaded. */
function isTypeOnly(node: Node): boolean {
  const isType = (value: unknown): boolean => value === "type" || value === "typeof";
  if (isType(node.importKind) || isType(node.exportKind)) return true;
  const specifiers = (node.specifiers as Node[] | undefined) ?? [];
  return specifiers.length > 0 && specifiers.every((entry) => isType(entry.importKind) || isType(entry.exportKind));
}

/** The module specifier a node names, or null. */
function specifierOf(node: Node): string | null {
  if (isTypeOnly(node)) return null;
  if (IMPORT_DECLARATIONS.has(node.type) && node.source) return stringValue(node.source);
  if (isRequireOrImportCall(node)) return stringValue((node.arguments as unknown[])[0]);
  return null;
}

/** Every static module specifier a file names (import, export-from, import(), require()), with the first node naming it. */
export function moduleReferences(program: Node): Map<string, Node> {
  const found = new Map<string, Node>();
  walk(program, (node) => {
    const value = specifierOf(node);
    if (value !== null && !found.has(value)) found.set(value, node);
  });
  return found;
}

export const moduleSpecifiers = (program: Node): string[] => [...moduleReferences(program).keys()];
