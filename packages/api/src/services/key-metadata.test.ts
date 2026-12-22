import { describe, expect, it } from "vitest";
import { CHATGPT_AUTH_CLAIM } from "../lib/chatgpt-claims";
import { valueMetadata } from "./key-metadata";

const idToken = (claims: Record<string, unknown>) =>
  `h.${Buffer.from(JSON.stringify({ [CHATGPT_AUTH_CLAIM]: claims })).toString("base64url")}.s`;

const authJson = (tokens: Record<string, unknown>) =>
  JSON.stringify({
    auth_mode: "chatgpt",
    tokens: { access_token: "at", refresh_token: "rt", ...tokens },
  });

describe("valueMetadata of an OpenAI key", () => {
  it("keeps a sign-in's selected account and its plan", () => {
    expect(
      valueMetadata(
        "openai",
        authJson({
          account_id: "acc_selected",
          id_token: idToken({
            chatgpt_account_id: "acc_issued",
            chatgpt_plan_type: "plus",
          }),
        }),
      ),
    ).toEqual({
      authMode: "oauth",
      accountId: "acc_selected",
      planType: "plus",
    });
  });

  it.each([[undefined], [null], [""], [42]])(
    "keeps the id token's account when none is selected (%j)",
    (account_id) => {
      expect(
        valueMetadata(
          "openai",
          authJson({
            account_id,
            id_token: idToken({ chatgpt_account_id: "acc_issued" }),
          }),
        ),
      ).toEqual({ authMode: "oauth", accountId: "acc_issued", planType: null });
    },
  );

  it.each([[undefined], [null], [42], [{ planted: true }]])(
    "takes a sign-in whose id token is not text (%j)",
    (id_token) => {
      expect(valueMetadata("openai", authJson({ id_token }))).toEqual({
        authMode: "oauth",
        accountId: null,
        planType: null,
      });
    },
  );

  it("says only that an API key is one", () => {
    expect(valueMetadata("openai", `sk-proj-${"x".repeat(90)}`)).toEqual({
      authMode: "api-key",
    });
  });
});
