import {
  columnOf,
  identifierName,
  insideFunction,
  isFunctionNode,
  isNode,
  lineOf,
  moduleReferences,
  propertyName,
  stringValue,
  walk,
  withoutTypes,
  type Node,
} from "./ast.js";

/** What a matcher knows about the module and the app around it. */
export type ModuleContext = {
  program: Node;
  /** True for the proxy or middleware file of the app. */
  isProxy: boolean;
  /** Names the module imports from local modules that are axios or an instance of it. */
  importedAxios?: ReadonlySet<string>;
  /** The jsdom version this module gets, directly or through a package it imports; null when it cannot be read. */
  jsdomVersion?: (through?: string) => string | null;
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
    else if ((method === "mark" || method === "measure") && !insideClientEffect(ancestors)) {
      const owner = [...ancestors].reverse().find(isFunctionNode);
      if (owner !== undefined && !marks.has(owner)) marks.set(owner, node);
    }
  });
  return cleared ? [] : [...marks.values()].map(at);
};

/** `axios.create(...)`, on axios or on an instance. */
export function isAxiosCreate(node: Node, names: ReadonlySet<string>): boolean {
  if (node.type !== "CallExpression") return false;
  const callee = node.callee as Node;
  if (callee.type !== "MemberExpression" || propertyName(callee) !== "create") return false;
  const object = identifierName(callee.object);
  return object !== null && names.has(object);
}

/** Names bound to axios itself and to instances made by axios.create. */
export function axiosBindings(program: Node, imported: ReadonlySet<string> = new Set()): Set<string> {
  const names = new Set<string>(imported);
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
    if (id !== null && isNode(init) && isAxiosCreate(init, names)) names.add(id);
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

function axiosSignalCalls(program: Node, imported: ReadonlySet<string> | undefined): Node[] {
  const names = axiosBindings(program, imported);
  if (names.size === 0) return [];
  const calls: Node[] = [];
  walk(program, (node) => {
    if (node.type !== "CallExpression" && node.type !== "OptionalCallExpression") return;
    if (isAxiosCall(node, names) && ((node.arguments as unknown[]) ?? []).some(hasSignalProperty)) calls.push(node);
  });
  return calls;
}

const axiosSignalInProxy: Matcher = ({ program, isProxy, importedAxios }) =>
  isProxy ? axiosSignalCalls(program, importedAxios).map(at) : [];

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

/** Every name a declaration target binds: `a`, `{ a, b: c }`, `[a, ...b]`, `a = 1`. */
function boundNames(target: unknown): string[] {
  if (!isNode(target)) return [];
  switch (target.type) {
    case "Identifier":
      return [target.name as string];
    case "ObjectPattern":
      return ((target.properties as Node[]) ?? []).flatMap((entry) => boundNames(entry.type === "RestElement" ? entry : entry.value));
    case "ArrayPattern":
      return ((target.elements as unknown[]) ?? []).flatMap(boundNames);
    case "RestElement":
      return boundNames(target.argument);
    case "AssignmentPattern":
      return boundNames(target.left);
    default:
      return [];
  }
}

function declaredBy(statement: unknown): string[] {
  if (!isNode(statement)) return [];
  if (statement.type === "FunctionDeclaration" || statement.type === "ClassDeclaration") return boundNames(statement.id);
  if (statement.type !== "VariableDeclaration") return [];
  return ((statement.declarations as Node[]) ?? []).flatMap((item) => boundNames(item.id));
}

const namesOfFunction = new WeakMap<Node, Set<string>>();

/** A function's parameters and every `var` in it: those belong to the whole function, however deep the block. */
function functionNames(scope: Node): Set<string> {
  const known = namesOfFunction.get(scope);
  if (known !== undefined) return known;
  const names = new Set(((scope.params as unknown[]) ?? []).flatMap(boundNames));
  walk(scope, (node, ancestors) => {
    if (node.type !== "VariableDeclaration" || node.kind !== "var") return;
    if (ancestors.findLast(isFunctionNode) === scope) for (const name of declaredBy(node)) names.add(name);
  });
  namesOfFunction.set(scope, names);
  return names;
}

/** Whether a scope between the module and the node declares `name` again, so the node means that one. */
function isShadowed(name: string, ancestors: Node[]): boolean {
  return ancestors.some((scope) => {
    if (isFunctionNode(scope)) return functionNames(scope).has(name);
    if (scope.type === "BlockStatement") return ((scope.body as unknown[]) ?? []).flatMap(declaredBy).includes(name);
    if (scope.type === "SwitchStatement") {
      return (scope.cases as Node[]).flatMap((entry) => entry.consequent as unknown[]).flatMap(declaredBy).includes(name);
    }
    if (scope.type === "CatchClause") return boundNames(scope.param).includes(name);
    return [scope.init, scope.left].flatMap(declaredBy).includes(name);
  });
}

type Usage = { declared: Map<string, Node>; added: Set<string>; removed: Set<string> };

/** The module's collection a node names, or null when it is something else or a local of the same name. */
function collectionName(node: unknown, ancestors: Node[], usage: Usage): string | null {
  const name = identifierName(node);
  return name !== null && usage.declared.has(name) && !isShadowed(name, ancestors) ? name : null;
}

function noteCollectionCall(node: Node, ancestors: Node[], usage: Usage): void {
  const callee = node.callee as Node;
  if (callee.type !== "MemberExpression" && callee.type !== "OptionalMemberExpression") return;
  const object = collectionName(callee.object, ancestors, usage);
  const method = propertyName(callee);
  if (object === null || method === null) return;
  if (ADDERS.has(method) && insideFunction(ancestors)) usage.added.add(object);
  if (REMOVERS.has(method)) usage.removed.add(object);
}

function noteCollectionAssignment(node: Node, ancestors: Node[], usage: Usage): void {
  const left = node.left as Node;
  if (left.type === "Identifier") {
    const reassigned = collectionName(left, ancestors, usage);
    if (reassigned !== null) usage.removed.add(reassigned);
    return;
  }
  if (left.type !== "MemberExpression") return;
  const object = collectionName(left.object, ancestors, usage);
  if (object === null) return;
  // A literal index is one slot, written again and again: `hits[0] += 1` adds nothing.
  const literalIndex = isNode(left.property) && /^(Numeric|String)Literal$/.test(left.property.type);
  if (propertyName(left) === "length") usage.removed.add(object);
  else if (left.computed === true && !literalIndex && insideFunction(ancestors)) usage.added.add(object);
}

/** `delete cache[key]` */
function noteCollectionDelete(node: Node, ancestors: Node[], usage: Usage): void {
  const argument = node.argument as Node;
  if (node.operator !== "delete" || argument.type !== "MemberExpression") return;
  const object = collectionName(argument.object, ancestors, usage);
  if (object !== null) usage.removed.add(object);
}

const moduleCollectionOnlyAdded: Matcher = ({ program }) => {
  const declared = declaredCollections(program);
  if (declared.size === 0) return [];
  const usage: Usage = { declared, added: new Set<string>(), removed: new Set<string>() };
  walk(program, (node, ancestors) => {
    if (node.type === "CallExpression" || node.type === "OptionalCallExpression") noteCollectionCall(node, ancestors, usage);
    else if (node.type === "AssignmentExpression") noteCollectionAssignment(node, ancestors, usage);
    else if (node.type === "UpdateExpression" || node.type === "UnaryExpression") noteCollectionDelete(node, ancestors, usage);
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
  walk(program, (node, ancestors) => {
    if (node.type !== "CallExpression") return;
    const bare = calleeName(node.callee as Node);
    if (bare === "clearInterval") cleared = true;
    else if (bare === "setInterval" && !insideClientEffect(ancestors)) intervals.push(node);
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

/** The variable an axios call takes its signal from: `c` in `signal: c.signal`, `signal` in `{ signal }`. */
function signalSource(call: Node): string | null {
  for (const argument of (call.arguments as Node[]) ?? []) {
    if (argument.type !== "ObjectExpression") continue;
    for (const property of (argument.properties as Node[]) ?? []) {
      if (property.type !== "ObjectProperty") continue;
      if ((identifierName(property.key) ?? stringValue(property.key)) === "signal") return rootIdentifier(property.value);
    }
  }
  return null;
}

const abortSignalPerRequestProxy: Matcher = ({ program, isProxy, importedAxios }) => {
  if (!isProxy) return [];
  const names = axiosBindings(program, importedAxios);
  const found: Node[] = [];
  const insideAxios: Array<[number, number]> = [];
  // Per axios call: the variable its signal comes from and the functions that can see it.
  const forAxios: Array<{ name: string; within: Node[] }> = [];
  // The same for any other call: a signal `fetch` also gets is still this rule's.
  const forOthers: typeof forAxios = [];
  walk(program, (node, ancestors) => {
    if (node.type !== "CallExpression" && node.type !== "OptionalCallExpression") return;
    const isAxios = names.size > 0 && isAxiosCall(node, names);
    if (isAxios && node.start != null && node.end != null) insideAxios.push([node.start, node.end]);
    const name = signalSource(node);
    if (name !== null) (isAxios ? forAxios : forOthers).push({ name, within: ancestors.filter(isFunctionNode) });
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
    const declarator = ancestors.at(-1);
    const name = declarator?.type === "VariableDeclarator" ? identifierName(declarator.id) : null;
    const owner = ancestors.findLast(isFunctionNode);
    const passedTo = (calls: typeof forAxios): boolean =>
      calls.some((call) => call.name === name && call.within.includes(owner as Node));
    if (passedTo(forAxios) && !passedTo(forOthers)) return;
    if (hit && node.start != null && !insideAxios.some(([start, end]) => node.start! >= start && node.start! < end)) found.push(node);
  });
  return found.map(at);
};

/** `new JSDOM(...)` that runs once, when the module loads. */
function makesSharedWindow(program: Node): boolean {
  let found = false;
  walk(program, (node, ancestors) => {
    if (node.type !== "NewExpression" || calleeName(node.callee as Node) !== "JSDOM") return;
    // A class field that is not static is set again for each instance.
    const perInstance = ancestors.some((ancestor) => /^Class\w*Property$/.test(ancestor.type) && ancestor.static !== true);
    if (!perInstance && !insideFunction(ancestors)) found = true;
  });
  return found;
}

const AFFECTED_JSDOM = /^2[78]\./;

const dompurifySharedJsdom: Matcher = ({ program, jsdomVersion }) => {
  const references = moduleReferences(program);
  const affected = (through?: string): boolean => AFFECTED_JSDOM.test(jsdomVersion?.(through) ?? "");
  const isomorphic = references.get("isomorphic-dompurify");
  if (isomorphic !== undefined) return affected("isomorphic-dompurify") ? [at(isomorphic)] : [];
  const jsdom = references.get("jsdom");
  if (jsdom === undefined || !references.has("dompurify") || !makesSharedWindow(program)) return [];
  return affected() ? [at(jsdom)] : [];
};

const SENTRY_SERVER = ["@sentry/nextjs", "@sentry/node", "@sentry/node-core"];

/** The `includeLocalVariables: true` of an options object. */
function localVariablesOption(argument: unknown): Node | undefined {
  const options = isNode(argument) ? withoutTypes(argument) : undefined;
  if (options?.type !== "ObjectExpression") return undefined;
  return ((options.properties as Node[]) ?? []).find((property) => {
    if (property.type !== "ObjectProperty") return false;
    const value = withoutTypes(property.value as Node);
    const name = identifierName(property.key) ?? stringValue(property.key);
    return name === "includeLocalVariables" && value.type === "BooleanLiteral" && value.value === true;
  });
}

const sentryLocalVariables: Matcher = ({ program }) => {
  const references = moduleReferences(program);
  if (!SENTRY_SERVER.some((name) => references.has(name))) return [];
  const found: Node[] = [];
  walk(program, (node) => {
    if (node.type !== "CallExpression" || calleeName(node.callee as Node) !== "init") return;
    const option = localVariablesOption((node.arguments as unknown[])[0]);
    if (option !== undefined) found.push(option);
  });
  return found.map(at);
};

export const MATCHERS: Record<string, Matcher> = {
  "perf-entries-uncleared": perfEntriesUncleared,
  "axios-signal-in-proxy": axiosSignalInProxy,
  "dompurify-shared-jsdom": dompurifySharedJsdom,
  "sentry-local-variables": sentryLocalVariables,
  "module-collection-only-added": moduleCollectionOnlyAdded,
  "interval-never-cleared": intervalNeverCleared,
  "listener-per-request": listenerPerRequest,
  "abort-signal-per-request-proxy": abortSignalPerRequestProxy,
};
