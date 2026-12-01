import { z } from "zod";

/**
 * zod compiles a fast validator for each object schema with `new Function`
 * (`zod/v4/core/doc.js`). The source it generates comes from the schema's own
 * keys, which are fixed in next-leak's code, never from the data validated —
 * but it is still code built and run at runtime, and Socket flags it in every
 * release. jitless turns that path off: validation takes zod's ordinary
 * parser, and the `new Function` probe is skipped too.
 *
 * zod reads this when a schema is created, so this module is imported before
 * any other in each entry point.
 */
z.config({ jitless: true });
