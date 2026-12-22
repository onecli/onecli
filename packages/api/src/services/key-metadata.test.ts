import { describe, expect, it } from "vitest";

import { valueMetadata } from "./key-metadata";

const idToken = (claims: unknown) =>
  [
    "eyJhbGciOiJSUzI1NiJ9",
    Buffer.from(JSON.stringify(claims)).toString("base64url"),
    "sig",
  ].join(".");

const authJson = (tokens: Record<string, unknown>) =>
  JSON.stringify({
    auth_mode: "chatgpt",
    tokens: { access_token: "at", refresh_token: "rt", ...tokens },
  });

describe("valueMetadata for a ChatGPT sign-in", () => {
  it("keeps the account id and the plan, which the Codex stub carries", () => {
    const value = authJson({
      account_id: "acc_123",
      id_token: idToken({
        "https://api.openai.com/auth": { chatgpt_plan_type: "plus" },
      }),
    });

    expect(valueMetadata("openai", value)).toEqual({
      authMode: "oauth",
      accountId: "acc_123",
      planType: "plus",
    });
  });

  it("answers null for an account id and a plan it can't read", () => {
    expect(valueMetadata("openai", authJson({}))).toEqual({
      authMode: "oauth",
      accountId: null,
      planType: null,
    });
  });

  it.each([[{ planted: true }], [42], [null]])(
    "saves a sign-in whose id_token is not a string (%j), with no plan",
    (id_token) => {
      expect(
        valueMetadata("openai", authJson({ account_id: "acc_123", id_token })),
      ).toEqual({ authMode: "oauth", accountId: "acc_123", planType: null });
    },
  );

  it("adds neither to an API key", () => {
    expect(valueMetadata("openai", `sk-proj-${"x".repeat(90)}`)).toEqual({
      authMode: "api-key",
    });
  });
});
