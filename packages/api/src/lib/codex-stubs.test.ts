import { describe, expect, it } from "vitest";
import { chatgptClaimsOf } from "./chatgpt-claims";
import { buildCodexOAuthStub } from "./codex-stubs";
import type { CodexStubAccount } from "./codex-stubs";

const tokensOf = (account: CodexStubAccount): Record<string, string> =>
  JSON.parse(buildCodexOAuthStub(account)).tokens;

describe("buildCodexOAuthStub", () => {
  it("names the account and the plan where Codex reads them", () => {
    const tokens = tokensOf({ accountId: "acc_a", planType: "plus" });
    expect(tokens.account_id).toBe("acc_a");
    expect(chatgptClaimsOf(tokens.id_token)).toEqual({
      accountId: "acc_a",
      planType: "plus",
    });
  });

  it("holds no credential", () => {
    expect(tokensOf({ accountId: "acc_a", planType: "plus" })).toMatchObject({
      access_token: "onecli-managed",
      refresh_token: "onecli-managed",
    });
  });

  // A made-up account fails Codex's workspace check, and a made-up plan
  // turns its features on or off.
  it("leaves out what is not known, in both places", () => {
    const tokens = tokensOf({});
    expect(tokens).not.toHaveProperty("account_id");
    expect(chatgptClaimsOf(tokens.id_token)).toEqual({
      accountId: null,
      planType: null,
    });
  });

  it("is stamped with the time it was built", () => {
    const before = Date.now();
    const { last_refresh } = JSON.parse(buildCodexOAuthStub({}));
    expect(Date.parse(last_refresh)).toBeGreaterThanOrEqual(before);
  });
});
