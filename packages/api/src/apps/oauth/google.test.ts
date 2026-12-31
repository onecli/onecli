import { describe, expect, it } from "vitest";
import { buildGoogleAuthUrl } from "./google";

const BASE = {
  appCredentials: { clientId: "client-1" },
  redirectUri: "https://api.example.com/v1/apps/gmail/callback",
  scopes: ["openid", "https://www.googleapis.com/auth/gmail.readonly"],
  state: "signed-state",
};

describe("buildGoogleAuthUrl", () => {
  it("asks for consent and offline access, with no account named", () => {
    const url = new URL(buildGoogleAuthUrl(BASE));
    expect(url.origin + url.pathname).toBe(
      "https://accounts.google.com/o/oauth2/v2/auth",
    );
    expect(url.searchParams.get("client_id")).toBe("client-1");
    expect(url.searchParams.get("scope")).toBe(BASE.scopes.join(" "));
    expect(url.searchParams.get("state")).toBe("signed-state");
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("prompt")).toBe("consent");
    // A new connection: the person picks the account.
    expect(url.searchParams.has("login_hint")).toBe(false);
  });

  it("asks which account when one more is being added", () => {
    const url = new URL(buildGoogleAuthUrl({ ...BASE, chooseAccount: true }));
    expect(url.searchParams.get("prompt")).toBe("select_account consent");
    expect(url.searchParams.has("login_hint")).toBe(false);
  });

  it("names the account of a connection being signed in again", () => {
    const url = new URL(
      buildGoogleAuthUrl({ ...BASE, accountHint: "sam@acme.com" }),
    );
    expect(url.searchParams.get("login_hint")).toBe("sam@acme.com");
    // Still the permissions screen: only the account step is skipped.
    expect(url.searchParams.get("prompt")).toBe("consent");
  });
});
