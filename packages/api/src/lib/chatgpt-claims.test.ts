import { describe, expect, it } from "vitest";
import { CHATGPT_AUTH_CLAIM, chatgptClaimsOf } from "./chatgpt-claims";

const tokenOf = (payload: unknown) =>
  `h.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.s`;

const NOTHING = { accountId: null, planType: null };

describe("chatgptClaimsOf", () => {
  it("reads the account and the plan", () => {
    expect(
      chatgptClaimsOf(
        tokenOf({
          [CHATGPT_AUTH_CLAIM]: {
            chatgpt_account_id: "acc_a",
            chatgpt_plan_type: "plus",
          },
        }),
      ),
    ).toEqual({ accountId: "acc_a", planType: "plus" });
  });

  it("reads one when the other is missing, empty or not text", () => {
    expect(
      chatgptClaimsOf(
        tokenOf({ [CHATGPT_AUTH_CLAIM]: { chatgpt_account_id: "acc_a" } }),
      ),
    ).toEqual({ accountId: "acc_a", planType: null });
    expect(
      chatgptClaimsOf(
        tokenOf({
          [CHATGPT_AUTH_CLAIM]: {
            chatgpt_account_id: "",
            chatgpt_plan_type: "plus",
          },
        }),
      ),
    ).toEqual({ accountId: null, planType: "plus" });
    expect(
      chatgptClaimsOf(
        tokenOf({
          [CHATGPT_AUTH_CLAIM]: {
            chatgpt_account_id: "acc_a",
            chatgpt_plan_type: 1,
          },
        }),
      ),
    ).toEqual({ accountId: "acc_a", planType: null });
  });

  it.each([
    ["no token", undefined],
    ["a null token", null],
    ["an object in the token's place", { planted: true }],
    ["text that is not a token", "planted"],
    ["a token with no ChatGPT claim", tokenOf({ sub: "someone" })],
    ["a claim that is not an object", tokenOf({ [CHATGPT_AUTH_CLAIM]: "x" })],
  ])("answers nothing for %s", (_, idToken) => {
    expect(chatgptClaimsOf(idToken)).toEqual(NOTHING);
  });
});
