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

/** Local names that refer to a `performance` object, and those bound to the perf_hooks module. */
function performanceBindings(program: Node): { objects: Set<string>; modules: Set<string>; shadowed: Set<string> } {
  const objects = new Set<string>(["performance"]);
  const modules = new Set<string>();
  const shadowed = new Set<string>();
  for (const statement of bodyOf(program)) {
    if (statement.type === "ImportDeclaration") {
      const source = stringValue(statement.source) ?? "";
      for (const specifier of (statement.specifiers as Node[]) ?? []) {
        const local = identifierName(specifier.local);
        if (local === null) continue;
        if (!PERF_HOOKS.has(source)) {
          if (local === "performance") shadowed.add(local);
          continue;
        }
        if (specifier.type === "ImportSpecifier" && (identifierName(specifier.imported) ?? stringValue(specifier.imported)) === "performance") {
          objects.add(local);
          shadowed.delete(local);
        } else if (specifier.type !== "ImportSpecifier") {
          modules.add(local);
        }
      }
    } else if (statement.type === "VariableDeclaration") {
      for (const declaration of (statement.declarations as Node[]) ?? []) {
        const init = declaration.init as Node | null | undefined;
        if (!isNode(init) || init.type !== "CallExpression") continue;
        const callee = init.callee as Node;
        const firstArgument = (init.arguments as unknown[])[0];
        if (callee.type !== "Identifier" || callee.name !== "require" || !PERF_HOOKS.has(stringValue(firstArgument) ?? "")) continue;
        const id = declaration.id as Node;
        if (id.type === "Identifier") modules.add(id.name as string);
        if (id.type === "ObjectPattern") {
          for (const property of (id.properties as Node[]) ?? []) {
            const key = identifierName(property.key);
            const value = identifierName(property.value);
            if (key === "performance" && value !== null) objects.add(value);
          }
        }
      }
    }
  }
  for (const name of shadowed) objects.delete(name);
  return { objects, modules, shadowed };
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

const moduleCollectionOnlyAdded: Matcher = ({ program }) => {
  const declared = new Map<string, Node>();
  for (const statement of bodyOf(program)) {
    const declaration = statement.type === "ExportNamedDeclaration" ? (statement.declaration as Node | null) : statement;
    if (!isNode(declaration) || declaration.type !== "VariableDeclaration") continue;
    for (const item of (declaration.declarations as Node[]) ?? []) {
      const name = identifierName(item.id);
      if (name !== null && isCollectionInit(item.init)) declared.set(name, item);
    }
  }
  if (declared.size === 0) return [];
  const added = new Set<string>();
  const removed = new Set<string>();
  walk(program, (node, ancestors) => {
    if (node.type === "CallExpression") {
      const callee = node.callee as Node;
      if (callee.type !== "MemberExpression") return;
      const object = identifierName(callee.object);
      const method = propertyName(callee);
      if (object === null || method === null || !declared.has(object)) return;
      if (ADDERS.has(method) && insideFunction(ancestors)) added.add(object);
      if (REMOVERS.has(method)) removed.add(object);
    } else if (node.type === "AssignmentExpression") {
      const left = node.left as Node;
      if (left.type === "MemberExpression") {
        const object = identifierName(left.object);
        if (object !== null && declared.has(object)) {
          if (propertyName(left) === "length") removed.add(object);
          else if (left.computed === true && insideFunction(ancestors)) added.add(object);
        }
      } else if (left.type === "Identifier" && declared.has(left.name as string)) {
        removed.add(left.name as string);
      }
    } else if (node.type === "UpdateExpression" || node.type === "UnaryExpression") {
      // `delete cache[key]`
      const argument = node.argument as Node;
      if (node.operator === "delete" && argument.type === "MemberExpression") {
        const object = identifierName(argument.object);
        if (object !== null && declared.has(object)) removed.add(object);
      }
    }
  });
  return [...declared].filter(([name]) => added.has(name) && !removed.has(name)).map(([, node]) => at(node));
};

const intervalNeverCleared: Matcher = ({ program }) => {
  const intervals: Node[] = [];
  let cleared = false;
  walk(program, (node) => {
    if (node.type !== "CallExpression") return;
    const callee = node.callee as Node;
    const bare = callee.type === "Identifier" ? (callee.name as string) : callee.type === "MemberExpression" ? propertyName(callee) : null;
    if (bare === "clearInterval") cleared = true;
    else if (bare === "setInterval") intervals.push(node);
  });
  return cleared ? [] : intervals.map(at);
};

const LISTENER_OBJECTS_ON = new Set(["on", "addListener", "prependListener"]);

const listenerPerRequest: Matcher = ({ program }) => {
  const found: Node[] = [];
  walk(program, (node, ancestors) => {
    if (node.type !== "CallExpression" || !insideFunction(ancestors)) return;
    const callee = node.callee as Node;
    if (callee.type === "Identifier" && callee.name === "addEventListener") found.push(node);
    if (callee.type !== "MemberExpression") return;
    const method = propertyName(callee);
    if (method === "addEventListener") found.push(node);
    else if (method !== null && LISTENER_OBJECTS_ON.has(method) && identifierName(callee.object) === "process") found.push(node);
  });
  return found.map(at);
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
