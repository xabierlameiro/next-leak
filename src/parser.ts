/**
 * What the rest of the code, and the published types, see of a schema.
 *
 * The schemas are zod's and zod ships inside `dist/`, so a declaration that
 * named its types would send whoever imports this package looking for a module
 * they do not have. Each schema is declared as a `Parser` of a type written
 * out by hand; the compiler rejects one whose output is not that type.
 */
export type Parser<T> = {
  parse(value: unknown): T;
  safeParse(value: unknown): { success: true; data: T } | { success: false; error: { message: string } };
};
