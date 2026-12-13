import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Zero credentials on `/v2` (plan `vaults-items.md` section 12): no answer
 * of any `/v2` call has a field named like a value. Walks every response
 * schema of the checked-in OpenAPI file, following `$ref`s, and fails on a
 * field called `value`, `token`, `secret`, `password`, `ciphertext`,
 * `credential(s)`, `pollToken` or anything starting with `encrypted`. Four
 * answers show a secret once, on purpose, and none is a vault service: a new
 * key (field `key`), a new agent session's `token` (from the call that
 * starts it, or from the poll of a request the agent made), and a new
 * agent session request's `pollToken`. Each is allowed by its exact place,
 * and nowhere else.
 */

const VALUE_NAMED =
  /^(value|values|token|tokens|secret|secrets|password|passwords|ciphertext|credential|credentials|pollToken|encrypted.*)$/i;

/** The value-named fields a `/v2` answer may have, and where. */
const SHOWN_ONCE = [
  { name: "token", at: "StartedAgentSession" },
  { name: "token", at: "CollectedAgentSessionRequest" },
  { name: "pollToken", at: "StartedAgentSessionRequest" },
];

const isShownOnce = (field: { name: string; at: string }) =>
  SHOWN_ONCE.some((s) => s.name === field.name && s.at === field.at);

interface Doc {
  paths: Record<
    string,
    Record<string, { responses?: Record<string, unknown> }>
  >;
  components: { schemas: Record<string, unknown> };
}

const doc = JSON.parse(
  readFileSync(
    resolve(import.meta.dirname, "../../../openapi/v2.json"),
    "utf8",
  ),
) as Doc;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/** Every property name reachable from a schema, with where it was found. */
const fieldNames = (
  schema: unknown,
  at: string,
  seen: Set<string>,
  out: { name: string; at: string }[],
): void => {
  if (Array.isArray(schema)) {
    for (const s of schema) fieldNames(s, at, seen, out);
    return;
  }
  if (!isRecord(schema)) return;
  const ref = schema.$ref;
  if (typeof ref === "string") {
    const name = ref.replace("#/components/schemas/", "");
    if (seen.has(name)) return;
    seen.add(name);
    fieldNames(doc.components.schemas[name], name, seen, out);
    return;
  }
  if (isRecord(schema.properties)) {
    for (const [name, sub] of Object.entries(schema.properties)) {
      out.push({ name, at });
      fieldNames(sub, `${at}.${name}`, seen, out);
    }
  }
  // Everything else (content, schema, items, allOf, ...) is walked as is.
  for (const [key, sub] of Object.entries(schema)) {
    if (key !== "properties") fieldNames(sub, at, seen, out);
  }
};

const responseFields = () => {
  const out: { name: string; at: string }[] = [];
  for (const [path, ops] of Object.entries(doc.paths)) {
    for (const [method, op] of Object.entries(ops)) {
      for (const [status, response] of Object.entries(op.responses ?? {})) {
        fieldNames(
          response,
          `${method.toUpperCase()} ${path} ${status}`,
          new Set(),
          out,
        );
      }
    }
  }
  return out;
};

describe("/v2 answers carry no value", () => {
  it("no response schema has a field named like a value", () => {
    const hits = responseFields().filter(
      (f) => VALUE_NAMED.test(f.name) && !isShownOnce(f),
    );
    expect(hits).toEqual([]);
  });

  it("a session's token is in the start and the request's collect answers only", () => {
    const shown = responseFields().filter((f) => f.name === "token");
    expect(shown).toEqual([
      { name: "token", at: "CollectedAgentSessionRequest" },
      { name: "token", at: "StartedAgentSession" },
    ]);
    expect(responseFields().filter((f) => f.name === "credential")).toEqual([]);
    // Each schema is reached from one call only.
    const usersOf = (schema: string) =>
      Object.entries(doc.paths).flatMap(([path, ops]) =>
        Object.entries(ops)
          .filter(([, op]) => JSON.stringify(op).includes(`/${schema}"`))
          .map(([method]) => `${method.toUpperCase()} ${path}`),
      );
    expect(usersOf("StartedAgentSession")).toEqual(["POST /v2/agent-sessions"]);
    expect(usersOf("CollectedAgentSessionRequest")).toEqual([
      "POST /v2/agent-session-requests/{id}/token",
    ]);
  });

  it("a session request's poll token is in the answer that starts it only", () => {
    const shown = responseFields().filter((f) => f.name === "pollToken");
    expect(shown).toEqual([
      { name: "pollToken", at: "StartedAgentSessionRequest" },
    ]);
    const users = Object.entries(doc.paths).flatMap(([path, ops]) =>
      Object.entries(ops)
        .filter(([, op]) =>
          JSON.stringify(op.responses).includes('/StartedAgentSessionRequest"'),
        )
        .map(([method]) => `${method.toUpperCase()} ${path}`),
    );
    expect(users).toEqual(["POST /v2/agent-session-requests"]);
  });

  it("no answer of a session request carries the code a person types, but the one that starts it", () => {
    const shown = responseFields().filter((f) => f.name === "userCode");
    expect(shown).toEqual([
      { name: "userCode", at: "StartedAgentSessionRequest" },
    ]);
  });

  it("the walk reaches the service answers", () => {
    const names = new Set(responseFields().map((f) => f.name));
    for (const name of ["kind", "hosts", "permissionSummary", "tools"]) {
      expect(names.has(name)).toBe(true);
    }
  });

  it("the walk reaches the audit answer", () => {
    const names = new Set(responseFields().map((f) => f.name));
    for (const name of ["systemActor", "actorKind", "metadata"]) {
      expect(names.has(name)).toBe(true);
    }
  });

  it("the pattern catches every value-like name", () => {
    for (const name of [
      "value",
      "token",
      "secret",
      "password",
      "encryptedValue",
      "credentials",
      "ciphertext",
      "pollToken",
    ]) {
      expect(VALUE_NAMED.test(name)).toBe(true);
    }
    for (const name of ["name", "hosts", "app", "kind"]) {
      expect(VALUE_NAMED.test(name)).toBe(false);
    }
  });
});
