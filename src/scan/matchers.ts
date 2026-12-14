import {
  columnOf,
  identifierName,
  insideFunction,
  isFunctionNode,
  isNode,
  lineOf,
  propertyName,
  stringValue,
  walk,
  type Node,
} from "./ast.js";

/** What a matcher knows about the module and the app around it. */
export type ModuleContext = {
  program: Node;
  /** True for the proxy or middleware file of the app. */
  isProxy: boolean;
};

export type RawFinding = { line: number; column: number };

export type Matcher = (context: ModuleContext) => RawFinding[];

const PERF_HOOKS = new Set(["perf_hooks", "node:perf_hooks"]);

const at = (node: Node): RawFinding => ({ line: lineOf(node), column: columnOf(node) });

function bodyOf(program: Node): Node[] {
  return ((program.program as Node | undefined)?.body as Node[] | undefined) ?? [];
}

type PerformanceBindings = { objects: Set<string>; modules: Set<string>; shadowed: Set<string> };

function importPerformanceBindings(statement: Node, bindings: PerformanceBindings): void {
  const source = stringValue(statement.source) ?? "";
  for (const specifier of (statement.specifiers as Node[]) ?? []) {
    const local = identifierName(specifier.local);
    if (local === null) continue;
    if (!PERF_HOOKS.has(source)) {
      if (local === "performance") bindings.shadowed.add(local);
    } else if (specifier.type !== "ImportSpecifier") {
      bindings.modules.add(local);
    } else if ((identifierName(specifier.imported) ?? stringValue(specifier.imported)) === "performance") {
      bindings.objects.add(local);
      bindings.shadowed.delete(local);
    }
  }
}

function requirePerformanceBindings(declaration: Node, bindings: PerformanceBindings): void {
  const init = declaration.init as Node | null | undefined;
  if (!isNode(init) || init.type !== "CallExpression") return;
  const callee = init.callee as Node;
  const firstArgument = (init.arguments as unknown[])[0];
  if (callee.type !== "Identifier" || callee.name !== "require" || !PERF_HOOKS.has(stringValue(firstArgument) ?? "")) return;
  const id = declaration.id as Node;
  if (id.type === "Identifier") bindings.modules.add(id.name as string);
  if (id.type !== "ObjectPattern") return;
  for (const property of (id.properties as Node[]) ?? []) {
    const value = identifierName(property.value);
    if (identifierName(property.key) === "performance" && value !== null) bindings.objects.add(value);
  }
}

/** Local names that refer to a `performance` object, and those bound to the perf_hooks module. */
function performanceBindings(program: Node): PerformanceBindings {
  const bindings: PerformanceBindings = { objects: new Set<string>(["performance"]), modules: new Set<string>(), shadowed: new Set<string>() };
  for (const statement of bodyOf(program)) {
    if (statement.type === "ImportDeclaration") {
      importPerformanceBindings(statement, bindings);
    } else if (statement.type === "VariableDeclaration") {
      for (const declaration of (statement.declarations as Node[]) ?? []) requirePerformanceBindings(declaration, bindings);
    }
  }
  for (const name of bindings.shadowed) bindings.objects.delete(name);
  return bindings;
}

function isPerformanceObject(node: unknown, bindings: ReturnType<typeof performanceBindings>): boolean {
  if (!isNode(node)) return false;
  if (node.type === "Identifier") return bindings.objects.has(node.name as string);
  if (node.type === "MemberExpression") {
    const object = node.object as Node;
    const name = propertyName(node);
    if (name !== "performance") return false;
    if (object.type === "Identifier") return object.name === "globalThis" || bindings.modules.has(object.name as string);
  }
  return false;
}

/** The method called on a performance object, e.g. `mark` for `performance.mark(...)`. */
function performanceMethod(call: Node, bindings: ReturnType<typeof performanceBindings>): string | null {
  const callee = call.callee as Node;
  if (callee.type !== "MemberExpression" && callee.type !== "OptionalMemberExpression") return null;
  if (!isPerformanceObject(callee.object, bindings)) return null;
  return propertyName(callee);
}

const perfEntriesUncleared: Matcher = ({ program }) => {
  const bindings = performanceBindings(program);
  // One finding per function: the first call, not each mark and measure after it.
  const marks = new Map<Node, Node>();
  let cleared = false;
  walk(program, (node, ancestors) => {
    if (node.type !== "CallExpression" && node.type !== "OptionalCallExpression") return;
    const method = performanceMethod(node, bindings);
    if (method === "clearMarks" || method === "clearMeasures") cleared = true;
    else if (method === "mark" || method === "measure") {
      const owner = [...ancestors].reverse().find(isFunctionNode);
      if (owner !== undefined && !marks.has(owner)) marks.set(owner, node);
    }
  });
  return cleared ? [] : [...marks.values()].map(at);
};

/** Names bound to axios itself and to instances made by axios.create. */
function axiosBindings(program: Node): Set<string> {
  const names = new Set<string>();
  for (const statement of bodyOf(program)) {
    if (statement.type === "ImportDeclaration" && stringValue(statement.source) === "axios") {
      for (const specifier of (statement.specifiers as Node[]) ?? []) {
        const local = identifierName(specifier.local);
        if (local !== null && specifier.type !== "ImportSpecifier") names.add(local);
      }
    }
  }
  if (names.size === 0) return names;
  // An instance can be made anywhere; a module that makes one in a function still has it in scope there.
  walk(program, (node) => {
    if (node.type !== "VariableDeclarator") return;
    const init = node.init as Node | null | undefined;
    const id = identifierName(node.id);
    if (id === null || !isNode(init) || init.type !== "CallExpression") return;
    const callee = init.callee as Node;
    if (callee.type === "MemberExpression" && callee.object && identifierName(callee.object) !== null && names.has(identifierName(callee.object) as string) && propertyName(callee) === "create") {
      names.add(id);
    }
  });
  return names;
}

function rootIdentifier(node: unknown): string | null {
  let current = node;
  while (isNode(current)) {
    if (current.type === "Identifier") return current.name as string;
    if (current.type === "MemberExpression" || current.type === "OptionalMemberExpression") current = current.object;
    else return null;
  }
  return null;
}

function isAxiosCall(call: Node, names: Set<string>): boolean {
  const callee = call.callee as Node;
  if (callee.type === "Identifier") return names.has(callee.name as string);
  if (callee.type !== "MemberExpression" && callee.type !== "OptionalMemberExpression") return false;
  const root = rootIdentifier(callee.object);
  return root !== null && names.has(root) && propertyName(callee) !== "create";
}

function hasSignalProperty(argument: unknown): boolean {
  if (!isNode(argument) || argument.type !== "ObjectExpression") return false;
  return ((argument.properties as Node[]) ?? []).some((property) => {
    if (property.type !== "ObjectProperty" && property.type !== "ObjectMethod") return false;
    return (identifierName(property.key) ?? stringValue(property.key)) === "signal";
  });
}

function axiosSignalCalls(program: Node): Node[] {
  const names = axiosBindings(program);
  if (names.size === 0) return [];
  const calls: Node[] = [];
  walk(program, (node) => {
    if (node.type !== "CallExpression" && node.type !== "OptionalCallExpression") return;
    if (isAxiosCall(node, names) && ((node.arguments as unknown[]) ?? []).some(hasSignalProperty)) calls.push(node);
  });
  return calls;
}

const axiosSignalInProxy: Matcher = ({ program, isProxy }) => (isProxy ? axiosSignalCalls(program).map(at) : []);

const ADDERS = new Set(["set", "add", "push", "unshift"]);
const REMOVERS = new Set(["delete", "clear", "shift", "pop", "splice"]);

function isCollectionInit(init: unknown): boolean {
  if (!isNode(init)) return false;
  if (init.type === "ArrayExpression") return true;
  if (init.type !== "NewExpression") return false;
  const name = identifierName(init.callee);
  return name === "Map" || name === "Set";
}

function declaredCollections(program: Node): Map<string, Node> {
  const declared = new Map<string, Node>();
  for (const statement of bodyOf(program)) {
    const declaration = statement.type === "ExportNamedDeclaration" ? (statement.declaration as Node | null) : statement;
    if (!isNode(declaration) || declaration.type !== "VariableDeclaration") continue;
    for (const item of (declaration.declarations as Node[]) ?? []) {
      const name = identifierName(item.id);
      if (name !== null && isCollectionInit(item.init)) declared.set(name, item);
    }
  }
  return declared;
}

type Usage = { declared: Map<string, Node>; added: Set<string>; removed: Set<string> };

function noteCollectionCall(node: Node, ancestors: Node[], usage: Usage): void {
  const callee = node.callee as Node;
  if (callee.type !== "MemberExpression") return;
  const object = identifierName(callee.object);
  const method = propertyName(callee);
  if (object === null || method === null || !usage.declared.has(object)) return;
  if (ADDERS.has(method) && insideFunction(ancestors)) usage.added.add(object);
  if (REMOVERS.has(method)) usage.removed.add(object);
}

function noteCollectionAssignment(node: Node, ancestors: Node[], usage: Usage): void {
  const left = node.left as Node;
  if (left.type === "Identifier") {
    if (usage.declared.has(left.name as string)) usage.removed.add(left.name as string);
    return;
  }
  if (left.type !== "MemberExpression") return;
  const object = identifierName(left.object);
  if (object === null || !usage.declared.has(object)) return;
  if (propertyName(left) === "length") usage.removed.add(object);
  else if (left.computed === true && insideFunction(ancestors)) usage.added.add(object);
}

/** `delete cache[key]` */
function noteCollectionDelete(node: Node, usage: Usage): void {
  const argument = node.argument as Node;
  if (node.operator !== "delete" || argument.type !== "MemberExpression") return;
  const object = identifierName(argument.object);
  if (object !== null && usage.declared.has(object)) usage.removed.add(object);
}

const moduleCollectionOnlyAdded: Matcher = ({ program }) => {
  const declared = declaredCollections(program);
  if (declared.size === 0) return [];
  const usage: Usage = { declared, added: new Set<string>(), removed: new Set<string>() };
  walk(program, (node, ancestors) => {
    if (node.type === "CallExpression") noteCollectionCall(node, ancestors, usage);
    else if (node.type === "AssignmentExpression") noteCollectionAssignment(node, ancestors, usage);
    else if (node.type === "UpdateExpression" || node.type === "UnaryExpression") noteCollectionDelete(node, usage);
  });
  return [...declared].filter(([name]) => usage.added.has(name) && !usage.removed.has(name)).map(([, node]) => at(node));
};

/** The bare name a call goes through: `f` for `f()` and `a.f()`. */
function calleeName(callee: Node): string | null {
  if (callee.type === "Identifier") return callee.name as string;
  return callee.type === "MemberExpression" ? propertyName(callee) : null;
}

const intervalNeverCleared: Matcher = ({ program }) => {
  const intervals: Node[] = [];
  let cleared = false;
  walk(program, (node) => {
    if (node.type !== "CallExpression") return;
    const bare = calleeName(node.callee as Node);
    if (bare === "clearInterval") cleared = true;
    else if (bare === "setInterval") intervals.push(node);
  });
  return cleared ? [] : intervals.map(at);
};

const LISTENER_OBJECTS_ON = new Set(["on", "addListener", "prependListener"]);

function isListenerCall(callee: Node): boolean {
  if (callee.type === "Identifier") return callee.name === "addEventListener";
  if (callee.type !== "MemberExpression") return false;
  const method = propertyName(callee);
  if (method === "addEventListener") return true;
  return method !== null && LISTENER_OBJECTS_ON.has(method) && identifierName(callee.object) === "process";
}

const LISTENER_REMOVERS = new Set(["removeEventListener", "removeListener", "off"]);
const CLIENT_EFFECTS = new Set(["useEffect", "useLayoutEffect", "useInsertionEffect"]);

/** A `"use client"` module runs in the browser, not once per server request. */
function isClientModule(program: Node): boolean {
  const directives = ((program.program as Node | undefined)?.directives as Node[] | undefined) ?? [];
  return directives.some((directive) => (directive.value as Node | undefined)?.value === "use client");
}

function isListenerRemoval(callee: Node): boolean {
  if (callee.type === "Identifier") return callee.name === "removeEventListener";
  if (callee.type !== "MemberExpression") return false;
  const method = propertyName(callee);
  if (method === "removeEventListener") return true;
  return method !== null && LISTENER_REMOVERS.has(method) && identifierName(callee.object) === "process";
}

/** True when one of the enclosing functions is the callback of a React effect, which never runs on the server. */
function insideClientEffect(ancestors: Node[]): boolean {
  return ancestors.some((ancestor, index) => {
    if (!isFunctionNode(ancestor)) return false;
    const parent = ancestors[index - 1];
    if (parent?.type !== "CallExpression" || (parent.arguments as unknown[])?.[0] !== ancestor) return false;
    const name = calleeName(parent.callee as Node);
    return name !== null && CLIENT_EFFECTS.has(name);
  });
}

const listenerPerRequest: Matcher = ({ program }) => {
  if (isClientModule(program)) return [];
  const found: Node[] = [];
  let removed = false;
  walk(program, (node, ancestors) => {
    if (node.type !== "CallExpression") return;
    const callee = node.callee as Node;
    if (isListenerRemoval(callee)) removed = true;
    else if (insideFunction(ancestors) && isListenerCall(callee) && !insideClientEffect(ancestors)) found.push(node);
  });
  return removed ? [] : found.map(at);
};

const abortSignalPerRequestProxy: Matcher = ({ program, isProxy }) => {
  if (!isProxy) return [];
  const names = axiosBindings(program);
  const found: Node[] = [];
  const insideAxios: Array<[number, number]> = [];
  walk(program, (node) => {
    if ((node.type === "CallExpression" || node.type === "OptionalCallExpression") && names.size > 0 && isAxiosCall(node, names) && node.start != null && node.end != null) {
      insideAxios.push([node.start, node.end]);
    }
  });
  walk(program, (node, ancestors) => {
    if (!insideFunction(ancestors)) return;
    let hit = false;
    if (node.type === "NewExpression" && identifierName(node.callee) === "AbortController") hit = true;
    if (node.type === "CallExpression") {
      const callee = node.callee as Node;
      if (callee.type === "MemberExpression" && identifierName(callee.object) === "AbortSignal") {
        const method = propertyName(callee);
        hit = method === "timeout" || method === "any";
      }
    }
    if (hit && node.start != null && !insideAxios.some(([start, end]) => node.start! >= start && node.start! < end)) found.push(node);
  });
  return found.map(at);
};

export const MATCHERS: Record<string, Matcher> = {
  "perf-entries-uncleared": perfEntriesUncleared,
  "axios-signal-in-proxy": axiosSignalInProxy,
  "module-collection-only-added": moduleCollectionOnlyAdded,
  "interval-never-cleared": intervalNeverCleared,
  "listener-per-request": listenerPerRequest,
  "abort-signal-per-request-proxy": abortSignalPerRequestProxy,
};
