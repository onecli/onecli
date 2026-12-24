import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { activitySchema } from "@onecli/api/lib/openapi/activity";
import {
  agentSessionSchema,
  agentSessionSummarySchema,
  startedAgentSessionSchema,
} from "@onecli/api/lib/openapi/agent-sessions";
import {
  approvalDecidedSchema,
  approvalListSchema,
  approvalSchema,
} from "@onecli/api/lib/openapi/approvals";
import { appSchema } from "@onecli/api/lib/openapi/apps";
import {
  authKeySchema,
  createdAuthKeySchema,
  machineSchema,
} from "@onecli/api/lib/openapi/machines";
import { deviceSchema } from "@onecli/api/lib/openapi/devices";
import { createdKeySchema, keySchema } from "@onecli/api/lib/openapi/keys";
import {
  llmKeyOrderSchema,
  llmKeyOrderServiceSchema,
} from "@onecli/api/lib/openapi/llm-key-order";
import { llmKeyRestSchema } from "@onecli/api/lib/openapi/llm-key-rests";
import {
  mcpAuthorizationDecidedSchema,
  mcpAuthorizationSchema,
} from "@onecli/api/lib/openapi/mcp-authorizations";
import { meSchema } from "@onecli/api/lib/openapi/me";
import { createdOrgSchema, orgSchema } from "@onecli/api/lib/openapi/org";
import {
  orgAppSchema,
  orgAppSummarySchema,
} from "@onecli/api/lib/openapi/org-apps";
import { orgLogoSchema } from "@onecli/api/lib/openapi/org-logo";
import {
  orgMcpAppChangeSchema,
  orgMcpAppSchema,
} from "@onecli/api/lib/openapi/org-mcp-apps";
import { orgRuleSchema } from "@onecli/api/lib/openapi/org-rules";
import {
  keySourceSchema,
  permissionsSchema,
  serviceDetailsSchema,
  serviceSchema,
} from "@onecli/api/lib/openapi/services";
import {
  claimedSignupSchema,
  signupClaimSchema,
} from "@onecli/api/lib/openapi/signups";
import {
  sourceDetailsSchema,
  sourceEntrySchema,
  sourceSchema,
} from "@onecli/api/lib/openapi/sources";
import { usageSchema } from "@onecli/api/lib/openapi/usage";
import { vaultLogoSchema } from "@onecli/api/lib/openapi/vault-logo";
import {
  vaultMemberSchema,
  vaultRequestedServicesSchema,
  vaultSchema,
} from "@onecli/api/lib/openapi/vaults";

/**
 * No screen may draw a secret. This walks every `/v2` answer the web reads
 * and fails on a field named like one. The answers that carry a secret on
 * purpose are listed below, each shown once in one dialog that clears it on
 * close. A new answer the web reads goes in `READ`; a new secret one goes in
 * `SHOWN_ONCE` only with its dialog named.
 *
 * The lists close themselves: a case below reads every `lib/api/*.ts`
 * client and fails on a name it imports from the API's schemas that is in
 * neither list.
 */

const VALUE_NAMED = /value|token|secret|password|credential/i;

/** Each answer under the name the clients import it by. */
const READ: Record<string, z.ZodType> = {
  activitySchema,
  agentSessionSchema,
  agentSessionSummarySchema,
  approvalDecidedSchema,
  approvalListSchema,
  approvalSchema,
  appSchema,
  authKeySchema,
  deviceSchema,
  machineSchema,
  keySchema,
  llmKeyOrderSchema,
  llmKeyOrderServiceSchema,
  llmKeyRestSchema,
  orgAppSchema,
  orgAppSummarySchema,
  orgRuleSchema,
  keySourceSchema,
  permissionsSchema,
  serviceDetailsSchema,
  serviceSchema,
  sourceDetailsSchema,
  sourceEntrySchema,
  sourceSchema,
  usageSchema,
  vaultMemberSchema,
  vaultRequestedServicesSchema,
  vaultSchema,
  // What the claim page reads of a sign-up, and what a claim answers:
  // neither holds the link's token or the agent's key.
  ClaimedSignup: claimedSignupSchema,
  CreatedOrganization: createdOrgSchema,
  // A chat app's request to connect, and where its answer sends the
  // browser: the code on that address is the app's, and no screen draws it.
  McpAuthorization: mcpAuthorizationSchema,
  McpAuthorizationDecided: mcpAuthorizationDecidedSchema,
  Me: meSchema,
  Organization: orgSchema,
  OrgMcpApp: orgMcpAppSchema,
  OrgMcpAppChange: orgMcpAppChangeSchema,
  OrganizationLogo: orgLogoSchema,
  SignupClaim: signupClaimSchema,
  VaultLogo: vaultLogoSchema,
};

/** The answer, the field, and the one place it is drawn. */
const SHOWN_ONCE: Record<string, { schema: z.ZodType; fields: string[] }> = {
  // The New agent session dialog's token step
  // (`sessions/new-session/session-token-step.tsx`). The dialog holds the
  // token in its own state and drops it on close.
  startedAgentSessionSchema: {
    schema: startedAgentSessionSchema,
    fields: ["token"],
  },
  // The new key's dialog (`screens/keys/created-key-dialog.tsx`): the key
  // is in the dialog's own state and gone on Done. `key` is not a word the
  // pattern can hold (a `keyName` is no secret), so it is named here.
  createdKeySchema: { schema: createdKeySchema, fields: ["key"] },
  // The last step of New machine and of New auth key
  // (`screens/machines/created-auth-key.tsx`), and a sandbox's step of New
  // agent session (`sessions/new-session/sandbox-auth-key.tsx`): the auth
  // key is in its dialog's own state and gone on Done.
  createdAuthKeySchema: { schema: createdAuthKeySchema, fields: ["key"] },
};

/**
 * Fields named like a secret that hold none: each says something about
 * one. Listed by answer, so a new one has to be put here by hand.
 */
const ABOUT_A_SECRET: Record<string, string[]> = {
  // Whether a client secret is stored. The secret is written, never read.
  orgAppSchema: ["hasClientSecret"],
  // The same, and how the form draws a field: whether to hide what is
  // typed, and what a field that is not a secret starts with.
  orgAppSummarySchema: [
    "fields.isSecret",
    "fields.defaultValue",
    "hasClientSecret",
  ],
};

/**
 * What a client imports from the API's schemas that is not an answer a
 * screen reads: the error shape, read by `v2-client.ts` alone, and the
 * answer a person gives a chat app's request, which is sent.
 */
const NOT_AN_ANSWER = new Set(["ErrorBody", "McpAuthorizationDecision"]);

/** A request's body is sent, not read: `*BodySchema` is not walked. */
const SENT = /BodySchema$/;

/** Every field name in a schema, nested objects and arrays included. */
const fieldNames = (schema: unknown, path = ""): string[] => {
  if (schema instanceof z.ZodObject) {
    return Object.entries(schema.shape).flatMap(([key, child]) => [
      path + key,
      ...fieldNames(child, `${path}${key}.`),
    ]);
  }
  if (schema instanceof z.ZodArray) return fieldNames(schema.element, path);
  if (
    schema instanceof z.ZodOptional ||
    schema instanceof z.ZodNullable ||
    schema instanceof z.ZodDefault
  )
    return fieldNames(schema.unwrap(), path);
  return [];
};

/** The names a file imports from the API's schema files. */
const importedSchemaNames = (source: string): string[] =>
  [
    ...source.matchAll(
      /import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+"@onecli\/api\/lib\/openapi\/[^"]+"/g,
    ),
  ].flatMap(([, names = ""]) =>
    names
      .split(",")
      .map(
        (name) =>
          name
            .trim()
            .replace(/^type\s+/, "")
            .split(/\s+as\s+/)[0],
      )
      .filter((name): name is string => !!name),
  );

const valueNamed = (schema: z.ZodType) =>
  fieldNames(schema).filter((name) =>
    VALUE_NAMED.test(name.split(".").at(-1) ?? ""),
  );

describe("no /v2 answer the screens read has a value-named field", () => {
  it.each(Object.entries(READ))("%s", (name, schema) => {
    expect(fieldNames(schema).length).toBeGreaterThan(0);
    expect(valueNamed(schema)).toEqual(ABOUT_A_SECRET[name] ?? []);
  });

  it.each(Object.entries(SHOWN_ONCE))(
    "%s carries only its listed field",
    (_, { schema, fields }) => {
      expect(fieldNames(schema)).toEqual(expect.arrayContaining(fields));
      expect(
        valueNamed(schema).filter((name) => !fields.includes(name)),
      ).toEqual([]);
    },
  );

  it("every answer a client in lib/api imports is in one of the two lists", () => {
    const dir = new URL(".", import.meta.url);
    const clients = readdirSync(dir).filter(
      (name) => name.endsWith(".ts") && !name.includes(".test."),
    );
    expect(clients.length).toBeGreaterThan(20);
    const imported = clients.flatMap((file) =>
      importedSchemaNames(readFileSync(new URL(file, dir), "utf8")).map(
        (name) => ({ file, name }),
      ),
    );
    expect(imported.length).toBeGreaterThan(20);
    const listed = new Set([
      ...Object.keys(READ),
      ...Object.keys(SHOWN_ONCE),
      ...NOT_AN_ANSWER,
    ]);
    expect(
      imported.filter(({ name }) => !SENT.test(name) && !listed.has(name)),
    ).toEqual([]);
    // And nothing is listed that no client imports any more.
    const used = new Set(imported.map(({ name }) => name));
    expect([...listed].filter((name) => !used.has(name))).toEqual([]);
  });

  it("the import reader sees every name of a client's schema imports", () => {
    expect(
      importedSchemaNames(
        [
          'import type { z } from "zod";',
          "import type {",
          "  plantedSchema,",
          "  type Planted as Renamed,",
          '} from "@onecli/api/lib/openapi/planted";',
          'import { v2Get } from "./v2-client";',
          'import type { oneSchema } from "@onecli/api/lib/openapi/one";',
        ].join("\n"),
      ),
    ).toEqual(["plantedSchema", "Planted", "oneSchema"]);
  });

  it("the walk sees a nested value-named field", () => {
    const planted = z.object({
      id: z.string(),
      nested: z.array(z.object({ apiValue: z.string() })).optional(),
    });
    expect(valueNamed(planted)).toEqual(["nested.apiValue"]);
  });
});
