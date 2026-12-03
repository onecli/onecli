import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  agentSchema,
  createdAgentSchema,
} from "@onecli/api/lib/openapi/agents";
import { appSchema } from "@onecli/api/lib/openapi/apps";
import { createdOneUseConnectTokenSchema } from "@onecli/api/lib/openapi/connect-tokens";
import { itemSchema, permissionsSchema } from "@onecli/api/lib/openapi/items";
import { meSchema } from "@onecli/api/lib/openapi/me";
import { vaultSchema } from "@onecli/api/lib/openapi/vaults";

/**
 * No screen may draw a secret. This walks every `/v2` answer the web reads
 * and fails on a field named like one. The answers that carry a secret on
 * purpose are listed below, each shown once in one dialog that clears it on
 * close. A new answer the web reads goes in `READ`; a new secret one goes in
 * `SHOWN_ONCE` only with its dialog named.
 */

const VALUE_NAMED = /value|token|secret|password|credential/i;

const READ: Record<string, z.ZodType> = {
  Vault: vaultSchema,
  Item: itemSchema,
  ItemPermissions: permissionsSchema,
  Agent: agentSchema,
  App: appSchema,
  Me: meSchema,
};

/** The answer, the field, and the one place it is drawn. */
const SHOWN_ONCE: Record<string, { schema: z.ZodType; fields: string[] }> = {
  // No screen makes this call: an agent connects others by prompt.
  CreatedOneUseConnectToken: {
    schema: createdOneUseConnectTokenSchema,
    fields: ["connectToken"],
  },
  // No screen makes this call. Listed so the walk sees it is the one place.
  CreatedAgent: { schema: createdAgentSchema, fields: ["credential"] },
};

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

const valueNamed = (schema: z.ZodType) =>
  fieldNames(schema).filter((name) =>
    VALUE_NAMED.test(name.split(".").at(-1) ?? ""),
  );

describe("no /v2 answer the screens read has a value-named field", () => {
  it.each(Object.entries(READ))("%s", (_, schema) => {
    expect(fieldNames(schema).length).toBeGreaterThan(0);
    expect(valueNamed(schema)).toEqual([]);
  });

  it.each(Object.entries(SHOWN_ONCE))(
    "%s carries only its listed field",
    (_, { schema, fields }) => {
      expect(valueNamed(schema)).toEqual(fields);
    },
  );

  it("the walk sees a nested value-named field", () => {
    const planted = z.object({
      id: z.string(),
      nested: z.array(z.object({ apiValue: z.string() })).optional(),
    });
    expect(valueNamed(planted)).toEqual(["nested.apiValue"]);
  });
});
