import { describe, expect, it } from "vitest";
import { db } from "@onecli/db";
import { z } from "zod";
import { createOnpremAuth } from "./better-auth";
import { BETTER_AUTH_BASE_PATH } from "./better-auth-contract";

/**
 * The library's Prisma adapter compares the generated client with the tables
 * the library writes, and refuses EVERY auth request while they differ (a
 * required column it never fills, a column it writes that is gone). On a
 * self-host that is every sign-in. So the comparison runs here, on the
 * client this package ships, and a schema change that breaks it fails in CI
 * instead of on someone's install.
 *
 * It reads the client's data model only, so no database is needed.
 */

const secret = "test-better-auth-schema-secret-test-better-auth-schema";
const baseURL = "http://localhost:10256";

/** The part of the generated client's data model this file changes. */
const dataModel = z.looseObject({
  models: z.record(
    z.string(),
    z.looseObject({ fields: z.array(z.looseObject({ name: z.string() })) }),
  ),
});

/** `client`, with one more required column on `users` that nothing writes. */
const withUnwrittenRequiredColumn = (client: typeof db): typeof db => {
  const model = dataModel.parse(Reflect.get(client, "_runtimeDataModel"));
  const user = model.models.User;
  if (!user) throw new Error("the generated client has no User model");
  const changed = {
    ...model,
    models: {
      ...model.models,
      User: {
        ...user,
        fields: [
          ...user.fields,
          {
            name: "mustBeSet",
            dbName: "must_be_set",
            kind: "scalar",
            type: "String",
            isList: false,
            isRequired: true,
            isUnique: false,
            isId: false,
            isReadOnly: false,
            hasDefaultValue: false,
            isGenerated: false,
            isUpdatedAt: false,
          },
        ],
      },
    },
  };
  return new Proxy(client, {
    get: (target, prop, receiver) =>
      prop === "_runtimeDataModel"
        ? changed
        : Reflect.get(target, prop, receiver),
  });
};

describe("the generated client against the library's tables", () => {
  it("passes the library's check, so auth requests are served", async () => {
    const auth = createOnpremAuth({ secret, baseURL });
    const { checkSchema } = await auth.$context;
    // Registered at all: without it the check below would pass vacuously.
    expect(checkSchema).toBeTypeOf("function");
    await expect(Promise.resolve(checkSchema?.())).resolves.toBeUndefined();
  });

  it("control: a required column nothing writes refuses every request", async () => {
    const auth = createOnpremAuth({
      secret,
      baseURL,
      prisma: withUnwrittenRequiredColumn(db),
    });
    const { checkSchema } = await auth.$context;
    const mismatch = {
      code: "SCHEMA_MISMATCH",
      message: expect.stringContaining("mustBeSet"),
    };
    await expect(Promise.resolve(checkSchema?.())).rejects.toMatchObject(
      mismatch,
    );

    // Before any database read: the server's calls and a browser's alike
    // (the handler throws, and the server answers 500).
    await expect(
      auth.api.getSession({ headers: new Headers() }),
    ).rejects.toMatchObject(mismatch);
    await expect(
      auth.handler(
        new Request(`${baseURL}${BETTER_AUTH_BASE_PATH}/get-session`),
      ),
    ).rejects.toMatchObject(mismatch);
  });
});
