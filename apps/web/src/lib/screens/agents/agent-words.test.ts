import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  agoOf,
  createdByLabel,
  dayOf,
  lastRequest,
  momentOf,
  agentKind,
  agentSummary,
  kindLabel,
  providerLabel,
  runsOn,
  whereItRuns,
} from "./agent-words";

const NOW = Date.parse("2026-11-26T12:00:00.000Z");

describe("agent words", () => {
  it.each([
    ["boat", "Boat"],
    ["e2b", "E2B"],
    ["daytona", "Daytona"],
    ["aws-ec2", "AWS EC2"],
    ["docker", "Docker"],
    ["custom", "custom"],
    ["constructor", "constructor"],
  ])("labels provider %s", (provider, label) => {
    expect(providerLabel(provider)).toBe(label);
  });

  it("labels how a person created the agent, without confusing provider and identity", () => {
    expect(
      createdByLabel({
        via: "key",
        person: "Jane",
        keyName: "Manager",
        yourKey: null,
      }),
    ).toBe("Jane, with an API key");
    expect(
      createdByLabel({
        via: "connect",
        person: "Jane",
        keyName: null,
        yourKey: null,
      }),
    ).toBe("Jane, with a connect command");
    expect(
      createdByLabel({
        via: "signup",
        person: "Jane",
        keyName: null,
        yourKey: null,
      }),
    ).toBe("Jane, approved in the browser");
    expect(
      createdByLabel({
        via: "session",
        person: null,
        keyName: null,
        yourKey: null,
      }),
    ).toBe("In the dashboard");
    expect(createdByLabel(null)).toBe("Not known");
  });
  it("names the runtime, and says when it is not known", () => {
    expect(runsOn("docker")).toBe("Docker");
    expect(runsOn("linux")).toBe("Linux");
    expect(runsOn(null)).toBe("Linux");
    expect(runsOn("macos")).toBe("macOS");
    expect(runsOn("windows")).toBe("Windows");
  });

  it("says where an agent runs: its provider, else its machine", () => {
    expect(whereItRuns({ provider: "e2b", runtime: "linux" })).toBe("E2B");
    expect(whereItRuns({ provider: null, runtime: "macos" })).toBe("macOS");
    expect(whereItRuns({ provider: null, runtime: null })).toBe("Linux");
  });

  it("names the agents it knows, and keeps a label it does not", () => {
    expect(agentKind("claude")).toEqual({
      label: "Claude Code",
      icon: "/icons/claude-code.svg",
    });
    expect(kindLabel("codex")).toBe("Codex");
    expect(agentKind("something-new")).toBeNull();
    expect(kindLabel("something-new")).toBe("something-new");
    expect(agentKind("constructor")).toBeNull();
    expect(agentKind(null)).toBeNull();
  });

  it("has a picture for every agent it knows", () => {
    const pub = join(import.meta.dirname, "../../../../public");
    for (const kind of [
      "claude",
      "codex",
      "cursor",
      "hermes",
      "openclaw",
      "opencode",
    ]) {
      const icon = agentKind(kind)?.icon ?? "";
      expect({ kind, found: existsSync(join(pub, icon)) }).toEqual({
        kind,
        found: true,
      });
    }
  });

  it("says what one agent is and where it runs", () => {
    expect(
      agentSummary({ kind: "claude", provider: null, runtime: "macos" }),
    ).toBe("Claude Code on macOS");
    expect(
      agentSummary({ kind: "codex", provider: "boat", runtime: "linux" }),
    ).toBe("Codex on Boat");
    expect(
      agentSummary({ kind: "aider", provider: null, runtime: "docker" }),
    ).toBe("aider on Docker");
    expect(agentSummary({ kind: null, provider: null, runtime: "linux" })).toBe(
      "Runs on Linux",
    );
  });

  it("says how long ago, and never a time in the future", () => {
    expect(agoOf("2026-11-26T11:59:30.000Z", NOW)).toBe("just now");
    expect(agoOf("2026-11-26T11:55:00.000Z", NOW)).toBe("5 minutes ago");
    expect(agoOf("2026-11-26T09:00:00.000Z", NOW)).toBe("3 hours ago");
    expect(agoOf("2026-11-23T12:00:00.000Z", NOW)).toBe("3 days ago");
    expect(agoOf("2026-11-26T12:05:00.000Z", NOW)).toBe("just now");
    expect(agoOf("not a time", NOW)).toBe("");
  });

  it("says when there was no request in 30 days", () => {
    expect(lastRequest({ lastSeenAt: null }, NOW)).toBe("None in 30 days");
    expect(lastRequest({ lastSeenAt: "2026-11-26T11:00:00.000Z" }, NOW)).toBe(
      "1 hour ago",
    );
  });

  it("reads a day as day month year, or nothing for a broken time", () => {
    expect(dayOf("2026-11-26T12:00:00.000Z")).toBe("26 Nov 2026");
    expect(dayOf("x")).toBe("");
    expect(momentOf("2026-11-26T12:00:00.000Z")).toMatch(/^26 Nov 2026, /);
    expect(momentOf("x")).toBe("");
  });
});
