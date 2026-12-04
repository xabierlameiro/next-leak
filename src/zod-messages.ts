import { config } from "zod/mini";
import { en } from "zod/locales";

/**
 * zod/mini leaves the message of every issue as "Invalid input" until a locale
 * is loaded. A rejected `next-leak.config.json` has to say which key and what
 * was expected, so every module that defines a schema imports this one.
 */
config(en());
