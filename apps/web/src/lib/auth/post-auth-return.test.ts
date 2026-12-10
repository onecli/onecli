// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import {
  cliAuthReturn,
  isReturnPage,
  isSignInReturn,
  parkReturn,
  POST_AUTH_RETURN_KEY,
  takeParkedReturn,
  vaultLinkReturn,
} from "./post-auth-return";

const q = (s: string) => new URLSearchParams(s);

afterEach(() => localStorage.clear());

describe("vaultLinkReturn", () => {
  it("keeps a vault's short link, rebuilt from what it asks for", () => {
    const back = vaultLinkReturn(
      "/v/copcsrsijyrrnlim",
      q("add=resend&source=agent&session_name=trilili&x=1"),
    );
    expect(back).toBe("/v/copcsrsijyrrnlim?add=resend");
    expect(isReturnPage(back!)).toBe(true);
    expect(isSignInReturn(back!)).toBe(true);
  });

  it.each([
    ["add=github&org_access=acme", "?add=github&org_access=acme"],
    ["add=api.example.com", "?add=api.example.com"],
    ["session=ag-1", "?session=ag-1"],
    ["service=sv-1", "?service=sv-1"],
    ["reconnect=sv-1", "?reconnect=sv-1"],
    ["request=rq-1", "?request=rq-1"],
    ["", ""],
    // An unknown query is dropped: the link is the vault's alone.
    ["code=secret", ""],
    ["add=//evil.example", ""],
  ])("%s is parked as %s", (query, kept) => {
    const back = vaultLinkReturn("/v/v1", q(query));
    expect(back).toBe(`/v/v1${kept}`);
    expect(isReturnPage(back!)).toBe(true);
  });

  // Every vault made before the 16-letter ids has a UUID.
  it("keeps a link to an older vault", () => {
    const back = vaultLinkReturn(
      "/v/3f2a9c1e-7b4d-4e8a-9c0f-1a2b3c4d5e6f",
      q("add=gmail"),
    );
    expect(back).toBe("/v/3f2a9c1e-7b4d-4e8a-9c0f-1a2b3c4d5e6f?add=gmail");
    expect(isReturnPage(back!)).toBe(true);
  });

  it("refuses any other page", () => {
    expect(vaultLinkReturn("/v/v1/services", q("add=resend"))).toBeNull();
    expect(vaultLinkReturn("//evil/v/v1", q("add=resend"))).toBeNull();
    expect(vaultLinkReturn("/v/V1", q("add=resend"))).toBeNull();
    expect(vaultLinkReturn("/v/", q("add=resend"))).toBeNull();
  });

  it("is never fooled by a stored value of another shape", () => {
    for (const value of [
      "/v/v1?add=resend&code=secret",
      "/v/v1?code=secret&add=resend",
      "/v/v1?code=secret",
      "/v/v1?add=resend?x",
      "/v/v1?add=resend#frag",
      "/v/v1?",
      "https://evil.example/v/v1?add=a",
      "/o/o1/v/v1/services?add=resend",
    ]) {
      expect(isReturnPage(value), value).toBe(false);
    }
  });
});

describe("parkReturn", () => {
  it("parks a vault's short link with its query, taken back once", () => {
    parkReturn("/v/v1", q("add=gmail&source=agent&session_name=bot"));
    expect(localStorage.getItem(POST_AUTH_RETURN_KEY)).toBe("/v/v1?add=gmail");
    expect(takeParkedReturn()).toBe("/v/v1?add=gmail");
    expect(takeParkedReturn()).toBeNull();
  });

  it("parks a return page by its path alone, and nothing else", () => {
    parkReturn("/start-session", q("code=secret"));
    expect(localStorage.getItem(POST_AUTH_RETURN_KEY)).toBe("/start-session");
    localStorage.clear();
    parkReturn("/o/o1/vaults", q("add=gmail"));
    parkReturn("/o/o1/v/v1/sessions", q("connect=gmail"));
    expect(localStorage.getItem(POST_AUTH_RETURN_KEY)).toBeNull();
  });
});

describe("a terminal's sign-in link", () => {
  const CODE = "4ab3b525909d0f626d0ddc0c8d254c41";

  it("is parked with its code and taken back once", () => {
    parkReturn("/auth/cli", q(`code=${CODE}&next=https://evil.test`));
    expect(localStorage.getItem(POST_AUTH_RETURN_KEY)).toBe(
      `/auth/cli?code=${CODE}`,
    );
    expect(isSignInReturn(`/auth/cli?code=${CODE}`)).toBe(true);
    expect(takeParkedReturn()).toBe(`/auth/cli?code=${CODE}`);
    expect(takeParkedReturn()).toBeNull();
  });

  it("refuses a code of any other shape, and any other page", () => {
    expect(cliAuthReturn("/auth/cli", q("code=short"))).toBeNull();
    expect(cliAuthReturn("/auth/cli", q(`code=${CODE}x`))).toBeNull();
    expect(
      cliAuthReturn("/auth/cli", q(`code=${CODE.toUpperCase()}`)),
    ).toBeNull();
    expect(cliAuthReturn("/auth/cli", q(""))).toBeNull();
    expect(cliAuthReturn("/auth/login", q(`code=${CODE}`))).toBeNull();
    for (const stored of [
      `/auth/cli?code=${CODE}&next=//evil.test`,
      `//evil.test/auth/cli?code=${CODE}`,
      `/auth/cli?code=${CODE}#x`,
      `https://evil.test/auth/cli?code=${CODE}`,
    ]) {
      expect(isReturnPage(stored)).toBe(false);
    }
  });
});
