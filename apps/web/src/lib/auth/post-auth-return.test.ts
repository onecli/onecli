// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import {
  agentConnectReturn,
  cliAuthReturn,
  isReturnPage,
  isSignInReturn,
  parkReturn,
  POST_AUTH_RETURN_KEY,
  takeParkedReturn,
} from "./post-auth-return";

const q = (s: string) => new URLSearchParams(s);

afterEach(() => localStorage.clear());

describe("agentConnectReturn", () => {
  it("keeps an agent's connect link, rebuilt", () => {
    const back = agentConnectReturn(
      "/w/copcsrsijyrrnlim/connections",
      q(
        "connect=resend&source=agent&agent_name=trilili&agent_id=fcbc14ce-ea05&x=1",
      ),
    );
    expect(back).toBe(
      "/w/copcsrsijyrrnlim/connections?connect=resend&agent_id=fcbc14ce-ea05&agent_name=trilili",
    );
    expect(isReturnPage(back!)).toBe(true);
    expect(isSignInReturn(back!)).toBe(true);
  });

  it("takes `onecli request`'s sorted query", () => {
    expect(
      agentConnectReturn(
        "/w/glgoxzjqgjnfvalp/connections",
        q(
          "agent_id=14f267ce-bb45&agent_name=local-test-agent&connect=gmail&source=agent",
        ),
      ),
    ).toBe(
      "/w/glgoxzjqgjnfvalp/connections?connect=gmail&agent_id=14f267ce-bb45&agent_name=local-test-agent",
    );
  });

  // Every vault made before the 16-letter ids has a UUID, and an agent may
  // be named anything up to 64 characters.
  it("keeps a link to an older vault, for any agent name", () => {
    for (const name of ["O'Brien (laptop)!", "a*b~c", "café bot", "x&y=z"]) {
      const back = agentConnectReturn(
        "/w/3f2a9c1e-7b4d-4e8a-9c0f-1a2b3c4d5e6f/connections",
        q(`connect=gmail&agent_id=ag-1&agent_name=${encodeURIComponent(name)}`),
      );
      expect(back, name).not.toBeNull();
      expect(isReturnPage(back!), name).toBe(true);
      expect(new URL(back!, "https://x").searchParams.get("agent_name")).toBe(
        name,
      );
    }
  });

  it("refuses anything else", () => {
    expect(agentConnectReturn("/w/v1/connections", q(""))).toBeNull();
    expect(agentConnectReturn("/w/v1/agents", q("connect=resend"))).toBeNull();
    expect(
      agentConnectReturn("/w/v1/connections", q("connect=//evil.example")),
    ).toBeNull();
    expect(
      agentConnectReturn("//evil/w/v1/connections", q("connect=resend")),
    ).toBeNull();
    expect(
      agentConnectReturn("/w/V1/connections", q("connect=resend")),
    ).toBeNull();
  });

  it("is never fooled by a stored value of another shape", () => {
    for (const value of [
      "/w/v1/connections?connect=resend&code=secret",
      "/w/v1/connections?code=secret&connect=resend",
      "/w/v1/connections?agent_id=a&connect=resend",
      "/w/v1/connections?connect=resend?x",
      "/w/v1/connections?connect=resend#frag",
      "https://evil.example/w/v1/connections?connect=a",
      "/w/v1/connections",
    ]) {
      expect(isReturnPage(value), value).toBe(false);
    }
  });
});

describe("parkReturn", () => {
  it("parks an agent's connect link with its query, taken back once", () => {
    parkReturn(
      "/w/v1/connections",
      q("connect=gmail&source=agent&agent_id=ag-1&agent_name=bot"),
    );
    expect(localStorage.getItem(POST_AUTH_RETURN_KEY)).toBe(
      "/w/v1/connections?connect=gmail&agent_id=ag-1&agent_name=bot",
    );
    expect(takeParkedReturn()).toBe(
      "/w/v1/connections?connect=gmail&agent_id=ag-1&agent_name=bot",
    );
    expect(takeParkedReturn()).toBeNull();
  });

  it("parks a return page by its path alone, and nothing else", () => {
    parkReturn("/connect-agent", q("code=secret"));
    expect(localStorage.getItem(POST_AUTH_RETURN_KEY)).toBe("/connect-agent");
    localStorage.clear();
    parkReturn("/o/o1/vaults", q("connect=gmail"));
    parkReturn("/w/v1/agents", q("connect=gmail"));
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
