import { describe, expect, it } from "vitest";
import { generateNonce } from "../lib/oauth-state";
import { connectErrorQuery, retryFrom } from "./connect-error";

const read = (query: string) => Object.fromEntries(new URLSearchParams(query));

describe("retryFrom", () => {
  const state = (over: Record<string, unknown>) => ({
    provider: "gmail",
    nonce: generateNonce(),
    ...over,
  });

  it("is the vault, and the connection when one was signed in to again", () => {
    expect(retryFrom(state({ workspaceId: "v1" }))).toEqual({
      scope: { workspaceId: "v1" },
    });
    expect(retryFrom(state({ workspaceId: "v1", connectionId: "c1" }))).toEqual(
      { scope: { workspaceId: "v1" }, connectionId: "c1" },
    );
  });

  it("is the agent session whose link it was, when it reads as an id of ours", () => {
    expect(
      retryFrom(state({ workspaceId: "v1", agentSessionId: "ses_1-A" })),
    ).toEqual({ scope: { workspaceId: "v1" }, sessionId: "ses_1-A" });
    expect(
      retryFrom(state({ workspaceId: "v1", agentSessionId: "../../o/o2" })),
    ).toEqual({ scope: { workspaceId: "v1" } });
  });

  it("is the organization for an organization's connect", () => {
    expect(
      retryFrom(state({ scope: "organization", organizationId: "o1" })),
    ).toEqual({ scope: { orgId: "o1" } });
  });

  it("is nothing for a state that names neither", () => {
    expect(retryFrom(state({}))).toBeNull();
    expect(retryFrom(state({ workspaceId: 7 }))).toBeNull();
    expect(retryFrom(state({ scope: "organization" }))).toBeNull();
  });
});

describe("connectErrorQuery", () => {
  it("is the status and the message alone when nothing more is known", () => {
    expect(connectErrorQuery("Invalid provider", null)).toBe(
      "status=error&message=Invalid%20provider",
    );
  });

  it("hands a new connect its vault back, so a retry names it", () => {
    expect(
      read(connectErrorQuery("x", { scope: { workspaceId: "v1" } })),
    ).toEqual({
      status: "error",
      message: "x",
      vaultId: "v1",
      // It still adds one: never taken for an account that is there.
      another: "1",
    });
  });

  it("hands a reconnect its connection back too", () => {
    expect(
      read(
        connectErrorQuery("x", {
          scope: { workspaceId: "v1" },
          connectionId: "c1",
        }),
      ),
    ).toEqual({
      status: "error",
      message: "x",
      vaultId: "v1",
      connectionId: "c1",
    });
  });

  it("hands the agent session back too", () => {
    expect(
      read(
        connectErrorQuery("x", {
          scope: { workspaceId: "v1" },
          sessionId: "s1",
        }),
      ),
    ).toEqual({
      status: "error",
      message: "x",
      vaultId: "v1",
      another: "1",
      session: "s1",
    });
  });

  it("names the organization for an organization's connection", () => {
    expect(
      read(
        connectErrorQuery("x", { scope: { orgId: "o1" }, connectionId: "c1" }),
      ),
    ).toEqual({
      status: "error",
      message: "x",
      orgId: "o1",
      connectionId: "c1",
    });
  });

  it("says a sign-in the person did not finish was cancelled", () => {
    expect(
      read(
        connectErrorQuery("Google authorization error", null, "access_denied"),
      ),
    ).toEqual({
      status: "error",
      message: "Google authorization error",
      reason: "cancelled",
    });
  });

  it("gives no reason for any other provider error", () => {
    expect(read(connectErrorQuery("x", null, "server_error"))).toEqual({
      status: "error",
      message: "x",
    });
  });

  it("encodes what it is given", () => {
    const query = connectErrorQuery("a&b=c d", {
      scope: { workspaceId: "v&1" },
    });
    expect(read(query)).toEqual({
      status: "error",
      message: "a&b=c d",
      vaultId: "v&1",
      another: "1",
    });
  });
});
