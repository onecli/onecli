// Writes the `/v2` OpenAPI file. `pnpm --filter @onecli/api openapi:write`
// writes packages/api/openapi/v2.json. With a path, writes there instead.
// With `--routes <path>`, also writes the mounted route list (for the check
// in scripts/openapi.test.mjs).
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  mountedV2Routes,
  openApiDocumentText,
} from "../src/lib/openapi/document";

const args = process.argv.slice(2);
const routesFlag = args.indexOf("--routes");
const routesPath = routesFlag >= 0 ? args[routesFlag + 1] : undefined;
const positional =
  routesFlag >= 0
    ? args.filter((_, i) => i !== routesFlag && i !== routesFlag + 1)
    : args;
const target =
  positional[0] ??
  resolve(dirname(fileURLToPath(import.meta.url)), "../openapi/v2.json");

mkdirSync(dirname(target), { recursive: true });
writeFileSync(target, openApiDocumentText());
if (routesPath) {
  writeFileSync(routesPath, `${JSON.stringify(mountedV2Routes(), null, 2)}\n`);
}
