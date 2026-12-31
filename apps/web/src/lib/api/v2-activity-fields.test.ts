import { describe, expect, it } from "vitest";
import { z } from "zod";
import { activitySchema } from "@onecli/api/lib/openapi/activity";
import { usageSchema } from "@onecli/api/lib/openapi/usage";

/**
 * The request log and its counts never carry a header value, a body or a
 * credential. This walks both answers and fails on a field named like a
 * value, so a field added to the route later cannot reach the screens
 * unseen.
 */

const VALUE_NAMED =
  /value|token|secret|password|credential|header|body|query|cookie/i;

/** Every field name in a schema, nested objects, arrays and unions included. */
const fieldNames = (schema: unknown, path = ""): string[] => {
  if (schema instanceof z.ZodObject) {
    return Object.entries(schema.shape).flatMap(([key, child]) => [
      path + key,
      ...fieldNames(child, `${path}${key}.`),
    ]);
  }
  if (schema instanceof z.ZodArray) return fieldNames(schema.element, path);
  if (schema instanceof z.ZodUnion)
    return schema.options.flatMap((option) => fieldNames(option, path));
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

describe("the activity and usage answers have no value-named field", () => {
  it.each([
    ["Activity", activitySchema],
    ["Usage", usageSchema],
  ] as const)("%s", (_, schema) => {
    expect(fieldNames(schema).length).toBeGreaterThan(0);
    expect(valueNamed(schema)).toEqual([]);
  });

  it("an activity row has exactly the fields the log draws from", () => {
    expect(Object.keys(activitySchema.shape).sort()).toEqual(
      [
        "answeredBy",
        "approval",
        "sessionId",
        "sessionName",
        "sessionStartedBy",
        "createdAt",
        "host",
        "id",
        "serviceIds",
        "services",
        "latencyMs",
        "method",
        "path",
        "provider",
        "result",
        "status",
        "vaultId",
      ].sort(),
    );
    // A service is its id and its name, nothing more.
    expect(
      fieldNames(activitySchema)
        .filter((name) => name.startsWith("services."))
        .sort(),
    ).toEqual(["services.id", "services.name"]);
    // Who answered is a name and whether they left: never a user id.
    expect(
      fieldNames(activitySchema)
        .filter((name) => name.startsWith("answeredBy."))
        .sort(),
    ).toEqual(["answeredBy.left", "answeredBy.person"]);
    // Who started the session: never the key it was started with.
    expect(
      fieldNames(activitySchema)
        .filter((name) => name.startsWith("sessionStartedBy."))
        .sort(),
    ).toEqual([
      "sessionStartedBy.identity",
      "sessionStartedBy.identity.deleted",
      "sessionStartedBy.identity.id",
      "sessionStartedBy.identity.kind",
      "sessionStartedBy.identity.name",
      "sessionStartedBy.identity.paused",
      "sessionStartedBy.mcpApp",
      "sessionStartedBy.mcpApp.id",
      "sessionStartedBy.mcpApp.name",
      "sessionStartedBy.person",
    ]);
  });

  it("the walk sees a nested value-named field", () => {
    const planted = z.object({
      id: z.string(),
      nested: z.array(z.object({ requestHeaders: z.string() })).optional(),
    });
    expect(valueNamed(planted)).toEqual(["nested.requestHeaders"]);
    const inUnion = z.object({
      app: z.union([z.object({ appToken: z.string() }), z.null()]),
    });
    expect(valueNamed(inUnion)).toEqual(["app.appToken"]);
  });
});
