import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../services/aws-external-id-service", () => ({
  ensureOrgAwsExternalId: async () => "external-id",
}));

import {
  resolveConnectCredentials,
  type DirectConnectionMethod,
} from "./connect-credentials";
import { getApps } from "./registry";

/** Every form of the catalog that takes credentials directly. */
const forms = getApps().flatMap((app) =>
  [app.connectionMethod, ...(app.additionalMethods ?? [])]
    .filter(
      (method): method is DirectConnectionMethod => method.type !== "oauth",
    )
    .map((method) => ({ app, method, name: `${app.id} (${method.type})` })),
);

const connect = (
  { app, method }: (typeof forms)[number],
  fields: Record<string, string>,
) =>
  resolveConnectCredentials(
    app.id,
    app,
    { method: method.type, fields },
    "org-1",
  );

const filled = (method: DirectConnectionMethod, value: string) =>
  Object.fromEntries(method.fields.map(({ name }) => [name, value]));

afterEach(() => vi.unstubAllGlobals());

describe("a form its app refuses by itself", () => {
  // A failure is a provider's answer, or its silence. A form nobody was asked
  // about has none, or a typing mistake reads as a refused credential.
  it.each(forms)("$name names no failure unasked", async (form) => {
    const asked = vi.fn(async () => new Response("{}", { status: 401 }));
    vi.stubGlobal("fetch", asked);
    for (const value of ["x", "not a value!", "0"]) {
      asked.mockClear();
      const result = await connect(form, filled(form.method, value));
      if (!result.ok && asked.mock.calls.length === 0)
        expect(result.failure, `${value}: ${result.error}`).toBeUndefined();
    }
  });

  const POSTGRES = {
    password: "pw",
    host: "db.example.com",
    port: "5432",
    database: "app",
    username: "agent",
    sslmode: "require",
  };
  const KEY = { clientEmail: "a@example.com", projectId: "p" };
  it.each([
    ["postgres", { ...POSTGRES, port: "abc" }, "Port must be a number"],
    ["stripe", { apiKey: "pk_test_1" }, "publishable key"],
    ["vertex-ai", { ...KEY, privateKey: "cut off" }, "could not be read"],
  ])("%s says what is wrong with it", async (id, fields, message) => {
    const asked = vi.fn();
    vi.stubGlobal("fetch", asked);
    const form = forms.find(({ app }) => app.id === id);
    if (!form) throw new Error(`no form for ${id}`);
    const result = await connect(form, fields);
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining(message),
    });
    expect(result).toHaveProperty("failure", undefined);
    expect(asked).not.toHaveBeenCalled();
  });
});
