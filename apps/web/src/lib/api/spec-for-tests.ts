import { existsSync, readFileSync } from "node:fs";

/**
 * The published `/v2` spec (`packages/api/openapi/v2.json`, and the private
 * routes' own file beside them when the build has it), for client
 * tests: a call a client makes must be one the API has, under the names
 * the API reads.
 */
interface SpecOperation {
  parameters?: { name: string; in: string }[];
}
type SpecPath = Partial<Record<string, SpecOperation>>;

const read = (file: URL) =>
  JSON.parse(readFileSync(file, "utf8")) as { paths: Record<string, SpecPath> };

const API = "../../../../../packages/api";
/** The routes of the private folders have a spec file of their own. */
const PRIVATE_SPEC = new URL(
  `${API}/src/private/openapi/v2.json`,
  import.meta.url,
);

/**
 * Whether this build has the private routes' spec. A test of a client that
 * calls one of them holds its calls to the spec only when it does: without
 * the private folders there is no such route and no file to hold it to.
 */
export const hasPrivateSpec = existsSync(PRIVATE_SPEC);

// One table of paths: the two files share none.
const spec = {
  paths: {
    ...read(new URL(`${API}/openapi/v2.json`, import.meta.url)).paths,
    ...(hasPrivateSpec ? read(PRIVATE_SPEC).paths : {}),
  },
};

const matches = (template: string, pathname: string): boolean => {
  const want = template.split("/");
  const got = pathname.split("/");
  return (
    want.length === got.length &&
    want.every((part, i) => part.startsWith("{") || part === got[i])
  );
};

/**
 * The spec's operation for a call a client sent, or a thrown error naming
 * what the spec lacks: the path, the method, or a query name. A literal
 * path wins over one with a `{parameter}` (`/verify` over `/{id}`).
 */
export const specOperation = (method: string, sent: string): SpecOperation => {
  const url = new URL(sent, "http://api.test");
  const found = Object.keys(spec.paths)
    .filter((template) => matches(template, url.pathname))
    .sort((a, b) => a.split("{").length - b.split("{").length)[0];
  if (!found) throw new Error(`The spec has no path for ${url.pathname}`);
  const operation = spec.paths[found]?.[method.toLowerCase()];
  if (!operation) throw new Error(`The spec has no ${method} ${found}`);
  const known = new Set(
    (operation.parameters ?? [])
      .filter((parameter) => parameter.in === "query")
      .map((parameter) => parameter.name),
  );
  for (const name of url.searchParams.keys()) {
    if (!known.has(name))
      throw new Error(`${method} ${found} takes no ?${name}=`);
  }
  return operation;
};

/**
 * Holds every `/v2` call a test's mocked `apiFetch` recorded to the spec:
 * for a client test's `afterEach`, before the mock is reset, so a path, a
 * method or a query name the API does not have fails the case that sent it.
 */
export const everyCallInSpec = (
  calls: readonly (readonly [path: string, init?: RequestInit])[],
): void => {
  for (const [path, init] of calls) {
    if (path.startsWith("/v2/")) specOperation(init?.method ?? "GET", path);
  }
};
