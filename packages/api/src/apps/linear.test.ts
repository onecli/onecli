import { describe, expect, it } from "vitest";
import { linear } from "./linear";
import { resolveAccessLevel } from "./access-level";

const method = linear.connectionMethod;
if (method.type !== "oauth") throw new Error("expected an OAuth definition");

const params = {
  appCredentials: { clientId: "client-id", clientSecret: "client-secret" },
  redirectUri: "https://api.example.com/v1/apps/linear/callback",
  scopes: ["read", "write"],
  state: "s",
};

describe("Linear access levels", () => {
  it("defaults to user access, the flow existing connections use", () => {
    expect(resolveAccessLevel(method, undefined)).toEqual({
      ok: true,
      value: "user",
    });
  });

  it("user access sends no actor parameter", async () => {
    const url = new URL(
      await method.buildAuthUrl({ ...params, accessLevel: "user" }),
    );
    expect(url.searchParams.has("actor")).toBe(false);
    expect(url.searchParams.get("scope")).toBe("read,write");
  });

  it("app access sends actor=app", async () => {
    const url = new URL(
      await method.buildAuthUrl({ ...params, accessLevel: "app" }),
    );
    expect(url.searchParams.get("actor")).toBe("app");
  });
});
