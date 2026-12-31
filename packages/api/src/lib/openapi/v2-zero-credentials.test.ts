import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Zero credentials on `/v2` (plan `vaults-items.md` section 12): no answer
 * of any `/v2` call has a field named like a value. Walks every response
 * schema of the checked-in OpenAPI file, following `$ref`s, and fails on a
 * field called `value`, `token`, `secret`, `password`, `ciphertext`,
 * `credential(s)`, `deviceKey`, `claimUrl`, `claimToken` or
 * anything starting with `encrypted`. A few answers show a secret once, on
 * purpose, and none is a vault service: a new key (field `key`: a
 * machine's auth key, a sign-up's own key and the one that replaces it), a
 * new agent session's `token`, and the `claimUrl` of an agent's sign-up,
 * which holds its claim token. Each is allowed by its exact place, and
 * nowhere else.
 */

const VALUE_NAMED =
  /^(value|values|token|tokens|secret|secrets|password|passwords|ciphertext|credential|credentials|deviceKey|claimUrl|claimToken|encrypted.*)$/i;

/** The answers that show a new key once, in its field `key`: a machine's
 *  auth key, an API key, a sign-up's own and the one that replaces it. */
const KEY_ANSWERS = [
  "CreatedAuthKey",
  "CreatedKey",
  "SignupKey",
  "StartedSignup",
];

/** Where `key` names something else: a rule condition's header or field. */
const NOT_A_KEY = ["OrgRule.conditions"];

/** The value-named fields a `/v2` answer may have, and where. */
const SHOWN_ONCE = [
  { name: "token", at: "StartedAgentSession" },
  { name: "claimUrl", at: "StartedSignup" },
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

  it("a session's token is in the answer that starts it only", () => {
    const shown = responseFields().filter((f) => f.name === "token");
    expect(shown).toEqual([{ name: "token", at: "StartedAgentSession" }]);
    expect(responseFields().filter((f) => f.name === "credential")).toEqual([]);
    // Each schema is reached from one call only.
    const usersOf = (schema: string) =>
      Object.entries(doc.paths).flatMap(([path, ops]) =>
        Object.entries(ops)
          .filter(([, op]) => JSON.stringify(op).includes(`/${schema}"`))
          .map(([method]) => `${method.toUpperCase()} ${path}`),
      );
    expect(usersOf("StartedAgentSession")).toEqual(["POST /v2/agent-sessions"]);
  });

  // The agent's own later reads, the change, the claim page's reads and
  // the claim answer never repeat them: the key and the link exist in the
  // 201 alone.
  it("a sign-up's key and claim link are in the answer that starts it only", () => {
    const shown = responseFields().filter((f) =>
      ["deviceKey", "claimUrl", "claimToken"].includes(f.name),
    );
    expect(shown).toEqual([{ name: "claimUrl", at: "StartedSignup" }]);
    const users = Object.entries(doc.paths).flatMap(([path, ops]) =>
      Object.entries(ops)
        .filter(([, op]) =>
          JSON.stringify(op.responses).includes('/StartedSignup"'),
        )
        .map(([method]) => `${method.toUpperCase()} ${path}`),
    );
    expect(users).toEqual(["POST /v2/signups"]);
  });

  // A key is shown by the call that makes it, once. No read repeats one. A
  // `key` with fields of its own (the identity's answer names the key it
  // was called with) is an object about a key, never the key.
  it("a key is in the answers that make one only", () => {
    const fields = responseFields();
    const shown = fields.filter(
      (f) =>
        f.name === "key" &&
        !NOT_A_KEY.includes(f.at) &&
        !fields.some((g) => g.at === `${f.at}.key`),
    );
    expect(shown.map((f) => f.at).sort()).toEqual(KEY_ANSWERS);
    const users = Object.entries(doc.paths).flatMap(([path, ops]) =>
      Object.entries(ops)
        .filter(([, op]) =>
          KEY_ANSWERS.some((at) =>
            JSON.stringify(op.responses).includes(`/${at}"`),
          ),
        )
        .map(([method]) => `${method.toUpperCase()} ${path}`),
    );
    expect(users.every((call) => call.startsWith("POST "))).toBe(true);
    expect(users).toContain("POST /v2/signups");
    expect(users).toContain("POST /v2/signups/me/key");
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
      "deviceKey",
    ]) {
      expect(VALUE_NAMED.test(name)).toBe(true);
    }
    for (const name of ["name", "hosts", "app", "kind"]) {
      expect(VALUE_NAMED.test(name)).toBe(false);
    }
  });
});
