import { existsSync } from "node:fs";
import { nextJsConfig } from "@onecli/eslint-config/next-js";

// The pinned list lives in the private folder, beside the files it names.
// A build without that folder has none of them, so nothing is exempt.
const LEFT = new URL("./src/private/web-db-imports-left.mjs", import.meta.url);
const WEB_DB_IMPORTS_LEFT = existsSync(LEFT)
  ? (await import(LEFT.href)).WEB_DB_IMPORTS_LEFT
  : [];

/**
 * The web app reaches data only through the API (`/v2`), never a database
 * client of its own. `src/private/web-db-imports.test.ts` pins the files still waiting
 * to move (`WEB_DB_IMPORTS_LEFT`): the list only shrinks. Tests may mock
 * `@onecli/db`.
 */
const noDatabaseClient = {
  files: ["src/**/*.{ts,tsx}"],
  ignores: [
    "src/**/*.test.{ts,tsx}",
    "src/**/__tests__/**",
    ...WEB_DB_IMPORTS_LEFT,
  ],
  rules: {
    "no-restricted-imports": [
      "error",
      {
        paths: [
          {
            name: "@onecli/db",
            message:
              "The web app reaches data through the /v2 API (lib/api + hooks), never @onecli/db.",
          },
        ],
        patterns: [
          {
            group: ["@onecli/db/*"],
            message:
              "The web app reaches data through the /v2 API (lib/api + hooks), never @onecli/db.",
          },
        ],
      },
    ],
  },
};

/** @type {import("eslint").Linter.Config[]} */
const config = [...nextJsConfig, noDatabaseClient];

export default config;
