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

/** Parses source text. Never executes it, never throws: a failure is a value. */
export function parseSource(code: string, file: string): ParseResult {
  const extension = path.extname(file);
  // `<T>(x) => x` is a generic arrow in .ts and a JSX tag in .tsx, so a .ts
  // file is tried without JSX first and with it second.
  const plain = extension === ".ts" || extension === ".mts" || extension === ".cts";
  try {
    return { ok: true, program: attempt(code, !plain) };
  } catch (first) {
    if (plain) {
      try {
        return { ok: true, program: attempt(code, true) };
      } catch {
        /* report the first error */
      }
    }
    const error = first as { message?: string; loc?: { line?: number }; lineNumber?: number };
    const message = String(error.message ?? "syntax error").replace(/\s*\(\d+:\d+\)\s*$/, "");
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

/** Every static module specifier a file names: import, export-from, import(), require(). */
export function moduleSpecifiers(program: Node): string[] {
  const found: string[] = [];
  walk(program, (node) => {
    if ((node.type === "ImportDeclaration" || node.type === "ExportAllDeclaration" || node.type === "ExportNamedDeclaration") && node.source) {
      const value = stringValue(node.source);
      if (value !== null) found.push(value);
    } else if (node.type === "CallExpression") {
      const callee = node.callee as Node;
      const args = node.arguments as unknown[];
      const isRequire = callee.type === "Identifier" && callee.name === "require";
      if ((isRequire || callee.type === "Import") && args.length >= 1) {
        const value = stringValue(args[0]);
        if (value !== null) found.push(value);
      }
    } else if (node.type === "ImportExpression") {
      const value = stringValue(node.source);
      if (value !== null) found.push(value);
    }
  });
  return found;
}
