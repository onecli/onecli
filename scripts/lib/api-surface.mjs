// Every path the api-server serves at the root of its origin, read from the
// code that serves it. The route guard tests use it so a new prefix cannot
// be mounted without every one-origin route table sending it to the api.
//
//   prefixes       a path and everything under it, by whole segments: the api's
//               own prefixes and the protected resource documents
//               (packages/api/src/lib/api-surface.ts), every app.route()
//               mount of the api-server, and better-auth's /auth
//   exactPaths     single paths outside every prefix: the files for agents
//               (routes/agent-discovery.ts) and the authorization server's
//               document
//   bareEndpoints  the prefixes whose own path is an endpoint too: /mcp and
//               the api's protected resource document
import { readFileSync } from "node:fs";
import { join } from "node:path";

// The `export const NAME = "/path";` constants of a source file.
const pathConstants = (source, file) => {
  const named = new Map(
    [...source.matchAll(/export const (\w+) =\s*"(\/[^"]+)";/g)].map((m) => [
      m[1],
      m[2],
    ]),
  );
  return (name) => {
    const value = named.get(name);
    if (!value) throw new Error(`${name} is not a path constant in ${file}`);
    return value;
  };
};

export const readApiPaths = (repo) => {
  const read = (rel) => readFileSync(join(repo, rel), "utf8");

  const surfaceSource = read("packages/api/src/lib/api-surface.ts");
  const surface = pathConstants(surfaceSource, "api-surface.ts");
  const list = surfaceSource.match(
    /export const API_SURFACE_PREFIXES = \[([^\]]*)\]/,
  );
  if (!list)
    throw new Error("API_SURFACE_PREFIXES not found in api-surface.ts");
  const surfacePrefixes = list[1]
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map(surface);
  if (surfacePrefixes.length === 0)
    throw new Error("API_SURFACE_PREFIXES is empty");

  const prefixes = new Set([
    ...surfacePrefixes,
    surface("OAUTH_PROTECTED_RESOURCE_PREFIX"),
  ]);
  const server = read("apps/api-server/src/app.ts");
  for (const m of server.matchAll(/app\.route\("(\/[^"]+)"/g))
    prefixes.add(m[1]);
  if (/BETTER_AUTH_BASE_PATH\}\/\*/.test(server)) prefixes.add("/auth");
  prefixes.delete("/"); // apiApp itself, mounted at the root with its own prefixes

  const discovery = pathConstants(
    read("packages/api/src/lib/agent-auth-discovery.ts"),
    "agent-auth-discovery.ts",
  );
  const files = [
    ...read("packages/api/src/routes/agent-discovery.ts").matchAll(
      /app\.get\(\s*(\w+)/g,
    ),
  ].map(([, name]) => discovery(name));

  return {
    prefixes: [...prefixes].sort(),
    exactPaths: [...files, surface("OAUTH_AUTHORIZATION_SERVER_PATH")]
      .filter((path) => !prefixes.has(path))
      .sort(),
    bareEndpoints: [surface("MCP_PREFIX"), ...files]
      .filter((path) => prefixes.has(path))
      .sort(),
  };
};
