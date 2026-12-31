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
    // The session that asked is kept, so its offer is still there after.
    ["add=resend&session=ag-1", "?add=resend&session=ag-1"],
    ["session=ag-1", "?session=ag-1"],
    ["service=sv-1", "?service=sv-1"],
    ["reconnect=sv-1", "?reconnect=sv-1"],
    ["", ""],
    // An unknown query is dropped: the link is the vault's alone.
    ["code=secret", ""],
    ["request=rq-1", ""],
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

  it("parks a vault's connect page as the vault's short link", () => {
    parkReturn("/o/o1/v/v1/connect", q("add=gmail&code=secret"));
    expect(localStorage.getItem(POST_AUTH_RETURN_KEY)).toBe("/v/v1?add=gmail");
    expect(takeParkedReturn()).toBe("/v/v1?add=gmail");
    localStorage.clear();
    // Only that page: another vault page, or a stored connect address, is
    // never parked or taken back.
    parkReturn("/o/o1/v/v1/connect/x", q("add=gmail"));
    expect(localStorage.getItem(POST_AUTH_RETURN_KEY)).toBeNull();
    expect(isReturnPage("/o/o1/v/v1/connect?add=gmail")).toBe(false);
  });

  it("parks a return page by its path alone, and nothing else", () => {
    parkReturn("/claim", q("code=secret"));
    expect(localStorage.getItem(POST_AUTH_RETURN_KEY)).toBe("/claim");
    localStorage.clear();
    parkReturn("/o/o1/vaults", q("add=gmail"));
    parkReturn("/o/o1/v/v1/sessions", q("connect=gmail"));
    expect(localStorage.getItem(POST_AUTH_RETURN_KEY)).toBeNull();
  });

  it("parks the approve page by its path, ids and all, taken back once", () => {
    const page = "/approve/copcsrsijyrrnlim/cmfx3k2a90001abcd";
    parkReturn(page);
    expect(localStorage.getItem(POST_AUTH_RETURN_KEY)).toBe(
      "/approve/copcsrsijyrrnlim/cmfx3k2a90001abcd",
    );
    expect(isSignInReturn(page)).toBe(true);
    expect(takeParkedReturn()).toBe(page);
    expect(takeParkedReturn()).toBeNull();
    // An older vault's id is a UUID.
    expect(
      isReturnPage("/approve/3f2a9c1e-7b4d-4e8a-9c0f-1a2b3c4d5e6f/sess_1"),
    ).toBe(true);
  });

  it("parks the request an approve link names, and nothing else of its query", () => {
    const page = "/approve/copcsrsijyrrnlim/cmfx3k2a90001abcd";
    const request = "3f2a9c1e-7b4d-4e8a-9c0f-1a2b3c4d5e6f";
    parkReturn(page, q(`next=https://evil.example&request=${request}&code=x`));
    expect(localStorage.getItem(POST_AUTH_RETURN_KEY)).toBe(
      `${page}?request=${request}`,
    );
    expect(isSignInReturn(`${page}?request=${request}`)).toBe(true);
    expect(takeParkedReturn()).toBe(`${page}?request=${request}`);
    expect(takeParkedReturn()).toBeNull();
    // No request, or one that does not read as an id: the page alone.
    for (const query of ["", "request=", "request=a b", "request=//evil"]) {
      parkReturn(page, q(query));
      expect(takeParkedReturn(), query).toBe(page);
    }
    // No other page keeps a request.
    parkReturn("/claim", q(`request=${request}`));
    expect(takeParkedReturn()).toBe("/claim");
  });

  it("takes back an approve page of exactly that shape, and nothing near it", () => {
    for (const value of [
      "/approve",
      "/approve/v1",
      "/approve/v1/",
      "/approve/v1/s1/",
      "/approve/v1/s1/more",
      "/approve/v1/s1?next=https://evil.example",
      "/approve/v1/s1?request=",
      "/approve/v1/s1?request=r1&next=https://evil.example",
      "/approve/v1/s1?next=x&request=r1",
      "/approve/v1/s1?request=r1?request=r2",
      "/approve/v1/s1?request=r1#frag",
      "/approve/v1/s1?request=%2F%2Fevil.example",
      `/approve/v1/s1?request=${"r".repeat(65)}`,
      "/approve/v1?request=r1",
      "/approve/v1/s1#frag",
      "/approve/v1/..%2F..%2Fauth",
      "/approve/v1/s 1",
      "/approve//s1",
      "//evil.example/approve/v1/s1",
      "https://evil.example/approve/v1/s1",
      "/approve/v1/s1\n/x",
      `/approve/${"v".repeat(65)}/s1`,
    ]) {
      expect(isReturnPage(value), value).toBe(false);
      localStorage.clear();
      parkReturn(value);
      expect(localStorage.getItem(POST_AUTH_RETURN_KEY), value).toBeNull();
    }
  });
});

describe("the page that answers a chat app's request", () => {
  const PAGE = "/authorize/3f2a9c1e-7b4d-4e8a-9c0f-1a2b3c4d5e6f";

  it("is parked by its path, taken back once", () => {
    parkReturn(PAGE, new URLSearchParams("next=https://evil.example"));
    expect(localStorage.getItem(POST_AUTH_RETURN_KEY)).toBe(PAGE);
    expect(isSignInReturn(PAGE)).toBe(true);
    expect(takeParkedReturn()).toBe(PAGE);
    expect(takeParkedReturn()).toBeNull();
  });

  it("is taken back in exactly that shape, and nothing near it", () => {
    for (const value of [
      "/authorize",
      "/authorize/",
      "/authorize/r1",
      `${PAGE}/`,
      `${PAGE}/more`,
      `${PAGE}?next=https://evil.example`,
      `${PAGE}#frag`,
      PAGE.toUpperCase(),
      `/${PAGE}`,
      `https://evil.example${PAGE}`,
      `${PAGE}\n/x`,
      "/authorize/..%2F..%2Fauth",
    ]) {
      expect(isReturnPage(value), value).toBe(false);
      localStorage.clear();
      parkReturn(value);
      expect(localStorage.getItem(POST_AUTH_RETURN_KEY), value).toBeNull();
    }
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

describe("the claim page", () => {
  const TOKEN = `oc_claim_${"a".repeat(43)}`;

  it("is parked as its bare path and taken back once", () => {
    parkReturn("/claim");
    expect(localStorage.getItem(POST_AUTH_RETURN_KEY)).toBe("/claim");
    expect(isSignInReturn("/claim")).toBe(true);
    expect(takeParkedReturn()).toBe("/claim");
    expect(takeParkedReturn()).toBeNull();
  });

  // The link's token is the page's own to keep, in the tab: it is never
  // part of what is parked, whatever the caller hands over.
  it("never parks a query with it", () => {
    parkReturn("/claim", q(`token=${TOKEN}&code=KTRM-DQWX`));
    expect(localStorage.getItem(POST_AUTH_RETURN_KEY)).toBe("/claim");
  });

  it("refuses the page with a token, a query or anything else on it", () => {
    for (const stored of [
      `/claim#${TOKEN}`,
      `/claim?token=${TOKEN}`,
      "/claim?code=KTRM-DQWX",
      "/claim/",
      "/claim/x",
      "/claims",
      "//evil.test/claim",
      "https://evil.test/claim",
    ]) {
      expect(isReturnPage(stored), stored).toBe(false);
      expect(isSignInReturn(stored), stored).toBe(false);
      localStorage.setItem(POST_AUTH_RETURN_KEY, stored);
      expect(takeParkedReturn(), stored).toBeNull();
    }
  });

  it("parks nothing for a path that only looks like it", () => {
    parkReturn(`/claim#${TOKEN}`);
    parkReturn("/claim/x");
    expect(localStorage.getItem(POST_AUTH_RETURN_KEY)).toBeNull();
  });
});
