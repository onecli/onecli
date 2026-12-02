import { describe, expect, it } from "vitest";
import {
  agentConnectQuery,
  appConnectPath,
  readAgentConnect,
} from "./agent-connect-link";

const q = (s: string) => new URLSearchParams(s);

describe("readAgentConnect", () => {
  it("reads the app and the agent, and nothing else", () => {
    expect(
      readAgentConnect(
        q("connect=google-calendar&source=agent&agent_id=ag-1&agent_name=bot"),
      ),
    ).toEqual({ app: "google-calendar", agentId: "ag-1", agentName: "bot" });
    expect(readAgentConnect(q("connect=gmail"))).toEqual({
      app: "gmail",
      agentId: null,
      agentName: null,
    });
  });

  it("is null without an app id, or with a value that cannot be one", () => {
    for (const s of [
      "",
      "agent_id=ag-1",
      "connect=",
      "connect=%2F%2Fevil.example",
      "connect=api.example.com",
      "connect=GitHub",
      "connect=-x",
    ]) {
      expect(readAgentConnect(q(s)), s).toBeNull();
    }
  });

  it("trims the agent's words and keeps them to 128 characters, whole", () => {
    const long = "é".repeat(200);
    const read = readAgentConnect(
      q(`connect=gmail&agent_name=${encodeURIComponent(`  ${long}  `)}`),
    );
    expect(read?.agentName).toBe("é".repeat(128));
    expect(readAgentConnect(q("connect=gmail&agent_id=%20%20"))?.agentId).toBe(
      null,
    );
  });
});

describe("agentConnectQuery", () => {
  it("writes the app first, then the agent", () => {
    expect(
      agentConnectQuery({ app: "gmail", agentId: "ag 1", agentName: "a&b" }),
    ).toBe("connect=gmail&agent_id=ag+1&agent_name=a%26b");
    expect(
      agentConnectQuery({ app: "gmail", agentId: null, agentName: null }),
    ).toBe("connect=gmail");
  });
});

describe("appConnectPath", () => {
  it("opens the app's full-page connect in the vault, for the agent", () => {
    expect(
      appConnectPath("o1", "v1", {
        app: "gmail",
        agentId: "ag-1",
        agentName: "linux-0a9",
      }),
    ).toBe(
      "/app-connect/gmail?workspaceId=v1&settingsOrg=o1&agent_id=ag-1&agent_name=linux-0a9",
    );
  });

  // `orgId` would ask for an organization's connection, which no agent can
  // be switched on for.
  it("never names the organization as the connection's owner", () => {
    const path = appConnectPath("o1", "v1", {
      app: "gmail",
      agentId: null,
      agentName: null,
    });
    expect(new URL(path, "https://x").searchParams.has("orgId")).toBe(false);
  });
});
