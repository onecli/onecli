import { describe, expect, it } from "vitest";
import type { AgentSessionStartedBy } from "@/lib/api/v2-agent-sessions";
import {
  agoOf,
  endsLabel,
  inListOrder,
  isNotOver,
  startedByWords,
  starterNote,
  lastUsed,
  serviceCountLabel,
  sessionEndedAt,
  sessionKind,
  sessionLine,
  starterLabel,
  starterMachineId,
  pausedSentence,
  whereItRuns,
} from "./session-words";

const NOW = Date.parse("2026-12-07T12:00:00.000Z");

const by = (over: Partial<AgentSessionStartedBy>): AgentSessionStartedBy => ({
  via: "dashboard",
  person: "Ada Lovelace",
  keyName: null,
  yourKey: null,
  identity: null,
  mcpApp: null,
  ...over,
});

describe("what a session's agent says of itself", () => {
  it("names where it runs by its provider first, then its machine", () => {
    expect(whereItRuns({ provider: "e2b", runtime: "linux" })).toBe("E2B");
    expect(whereItRuns({ provider: null, runtime: "macos" })).toBe("macOS");
    expect(whereItRuns({ provider: null, runtime: "freebsd" })).toBe("freebsd");
    expect(whereItRuns({ provider: null, runtime: null })).toBeNull();
  });

  it("knows the agents it has an icon for, and no other", () => {
    expect(sessionKind("claude")?.label).toBe("Claude Code");
    expect(sessionKind("my-bot")).toBeNull();
    expect(sessionKind(null)).toBeNull();
  });

  it("says one line, and nothing when the agent said nothing", () => {
    expect(
      sessionLine({ kind: "claude", provider: null, runtime: "macos" }),
    ).toBe("Claude Code on macOS");
    expect(sessionLine({ kind: "my-bot", provider: null, runtime: null })).toBe(
      "my-bot",
    );
    expect(sessionLine({ kind: null, provider: "boat", runtime: null })).toBe(
      "Runs on boat",
    );
    expect(
      sessionLine({ kind: null, provider: "aws-ec2", runtime: null }),
    ).toBe("Runs on AWS EC2");
    expect(sessionLine({ kind: null, provider: null, runtime: null })).toBe("");
  });
});

describe("who started a session", () => {
  it("names the person alone: how they started it is not said", () => {
    expect(starterLabel(by({}))).toBe("Ada Lovelace");
    expect(starterLabel(by({ via: "key", keyName: "ci-deploy" }))).toBe(
      "Ada Lovelace",
    );
    expect(starterLabel(by({ via: "request" }))).toBe("Ada Lovelace");
  });

  it("names the chat app a person connected, after the person", () => {
    const mcpApp = { id: "chatgpt" as const, name: "ChatGPT" };
    expect(starterLabel(by({ via: "mcp", mcpApp }))).toBe(
      "Ada Lovelace from ChatGPT",
    );
    expect(starterLabel(by({ via: "mcp", person: null, mcpApp }))).toBe(
      "A removed account from ChatGPT",
    );
  });

  it("says a removed account when the person is gone", () => {
    expect(starterLabel(by({ person: null }))).toBe("A removed account");
    expect(starterLabel(by({ via: "request", person: null }))).toBe(
      "A removed account",
    );
  });
});

describe("when a session was used and when it ends", () => {
  it("says how long ago, and never a time ahead", () => {
    expect(agoOf("2026-12-07T11:59:40.000Z", NOW)).toBe("just now");
    expect(agoOf("2026-12-07T11:55:00.000Z", NOW)).toBe("5 minutes ago");
    expect(agoOf("2026-12-04T12:00:00.000Z", NOW)).toBe("3 days ago");
    expect(agoOf("2026-12-07T12:05:00.000Z", NOW)).toBe("just now");
    expect(agoOf("nonsense", NOW)).toBe("");
  });

  it("says Never used for a session the gateway has not seen", () => {
    expect(lastUsed({ lastUsedAt: null }, NOW)).toBe("Never used");
    expect(lastUsed({ lastUsedAt: "2026-12-07T10:00:00.000Z" }, NOW)).toBe(
      "2 hours ago",
    );
  });

  // Days are the viewer's calendar days, so these are built in local time.
  it("counts days on the calendar: tomorrow is the next day, whatever the hour", () => {
    const at = (day: number, hour: number) =>
      new Date(2026, 11, day, hour).toISOString();
    const live = { status: "live", endedAt: null } as const;
    const lateEvening = new Date(2026, 11, 7, 22).getTime();
    const smallHours = new Date(2026, 11, 7, 1).getTime();
    // 25 hours ahead, across one midnight: tomorrow.
    expect(endsLabel({ ...live, expiresAt: at(8, 23) }, lateEvening)).toBe(
      "tomorrow",
    );
    // 47 hours ahead lands on the day after: never "tomorrow".
    expect(endsLabel({ ...live, expiresAt: at(9, 0) }, smallHours)).toBe(
      "in 2 days",
    );
    // The same going back.
    expect(agoOf(at(6, 21), lateEvening)).toBe("yesterday");
    expect(agoOf(at(5, 23), smallHours)).toBe("2 days ago");
  });

  it("a live session ends in words, or until ended", () => {
    const live = { status: "live", endedAt: null } as const;
    expect(
      endsLabel({ ...live, expiresAt: "2026-12-07T12:40:00.000Z" }, NOW),
    ).toBe("in 40 minutes");
    expect(
      endsLabel({ ...live, expiresAt: "2026-12-07T17:00:00.000Z" }, NOW),
    ).toBe("in 5 hours");
    expect(
      endsLabel({ ...live, expiresAt: "2026-12-14T12:00:00.000Z" }, NOW),
    ).toBe("in 7 days");
    expect(endsLabel({ ...live, expiresAt: null }, NOW)).toBe("Until ended");
    // The list is a little behind the server: never a time in the past.
    expect(
      endsLabel({ ...live, expiresAt: "2026-12-07T11:59:00.000Z" }, NOW),
    ).toBe("any moment");
  });

  it("a paused session is not over: it keeps its end, and has no day it stopped", () => {
    const paused = {
      status: "paused",
      endedAt: null,
      expiresAt: "2026-12-07T17:00:00.000Z",
    } as const;
    expect(isNotOver(paused)).toBe(true);
    expect(isNotOver({ status: "live" })).toBe(true);
    expect(isNotOver({ status: "expired" })).toBe(false);
    expect(isNotOver({ status: "ended" })).toBe(false);
    expect(endsLabel(paused, NOW)).toBe("in 5 hours");
    expect(endsLabel({ ...paused, expiresAt: null }, NOW)).toBe("Until ended");
    expect(sessionEndedAt(paused)).toBeNull();
  });

  it("says why a session is paused, with the starter's name or without", () => {
    expect(pausedSentence(by({}))).toBe(
      "Paused: Ada Lovelace can no longer use this vault. It works again when they can.",
    );
    expect(pausedSentence(by({ person: null }))).toBe(
      "Paused: the person who started it can no longer use this vault. It works again when they can.",
    );
  });

  it("a session that is over shows how long ago it stopped", () => {
    const ended = {
      status: "ended",
      endedAt: "2026-12-03T09:12:00.000Z",
      expiresAt: "2026-12-10T09:12:00.000Z",
    } as const;
    expect(sessionEndedAt(ended)).toBe("2026-12-03T09:12:00.000Z");
    expect(endsLabel(ended, NOW)).toBe("4 days ago");
    const expired = {
      status: "expired",
      endedAt: null,
      expiresAt: "2026-12-05T09:12:00.000Z",
    } as const;
    expect(sessionEndedAt(expired)).toBe("2026-12-05T09:12:00.000Z");
    expect(endsLabel(expired, NOW)).toBe("2 days ago");
    expect(
      sessionEndedAt({ status: "live", endedAt: null, expiresAt: null }),
    ).toBeNull();
  });

  it("counts services in the singular and the plural", () => {
    expect(serviceCountLabel(1)).toBe("1 service");
    expect(serviceCountLabel(6)).toBe("6 services");
    expect(serviceCountLabel(0)).toBe("0 services");
  });
});

describe("what ending a session does not stop: the key that started it", () => {
  const REST =
    "Whoever holds that key can start another session. To stop that, revoke the key.";
  const yours = (live: boolean) => ({
    id: "k1",
    agentKind: null,
    live,
  });

  it("says nothing for a session no key started", () => {
    expect(starterNote(by({ via: "dashboard" }))).toBeNull();
    expect(
      starterNote(by({ via: "request", keyName: "ci-deploy" })),
    ).toBeNull();
  });

  it("names another person's key", () => {
    expect(starterNote(by({ via: "key", keyName: "ci-deploy" }))).toBe(
      `It was started with Ada Lovelace's key “ci-deploy”. ${REST}`,
    );
  });

  it("says your key for your own live key, never the person's name", () => {
    expect(
      starterNote(
        by({ via: "key", keyName: "ci-deploy", yourKey: yours(true) }),
      ),
    ).toBe(`It was started with your key “ci-deploy”. ${REST}`);
  });

  it("says nothing of your own key that no longer works", () => {
    expect(
      starterNote(
        by({ via: "key", keyName: "ci-deploy", yourKey: yours(false) }),
      ),
    ).toBeNull();
  });

  it("says a key when the person is gone", () => {
    expect(
      starterNote(by({ via: "key", person: null, keyName: "ci-deploy" })),
    ).toBe(`It was started with a key “ci-deploy”. ${REST}`);
  });

  it("leaves the quoted name out for a key with no name", () => {
    expect(starterNote(by({ via: "key" }))).toBe(
      `It was started with Ada Lovelace's key. ${REST}`,
    );
  });
});

describe("inListOrder", () => {
  it("puts sessions that are not over first, newest first in each half", () => {
    // As the API answers: newest first.
    const rows = [
      { id: "a", status: "ended", kind: "claude" },
      { id: "b", status: "live", kind: null },
      { id: "c", status: "live", kind: "cursor" },
      { id: "d", status: "paused", kind: "claude" },
      { id: "e", status: "expired", kind: null },
    ] as const;
    expect(inListOrder(rows).map((row) => row.id)).toEqual([
      "b",
      "c",
      "d",
      "a",
      "e",
    ]);
  });
});

describe("a session an identity started", () => {
  const identity = (
    over: Partial<NonNullable<AgentSessionStartedBy["identity"]>> = {},
  ) => ({
    id: "idn1",
    name: "ci-runner",
    kind: "machine" as const,
    paused: false,
    deleted: false,
    ...over,
  });
  const byIdentity = (
    over: Partial<NonNullable<AgentSessionStartedBy["identity"]>> = {},
    person: string | null = null,
  ) => by({ via: "identity", person, identity: identity(over) });
  const device = { kind: "device" as const, name: "ada-mbp" };

  it("names a vault's machine by its name alone", () => {
    expect(starterLabel(byIdentity())).toBe("ci-runner");
  });

  it("names a device with its person", () => {
    expect(starterLabel(byIdentity(device, "Ada Lovelace"))).toBe(
      "ada-mbp, Ada Lovelace's device",
    );
    // The person's account is gone: the device's name alone.
    expect(starterLabel(byIdentity(device))).toBe("ada-mbp");
  });

  it("keeps the name of a deleted machine, and says it is deleted", () => {
    expect(starterLabel(byIdentity({ deleted: true }))).toBe(
      "ci-runner, deleted",
    );
  });

  it("links only to a vault's machine that is still there", () => {
    expect(starterMachineId(byIdentity())).toBe("idn1");
    expect(starterMachineId(byIdentity({ deleted: true }))).toBeNull();
    expect(starterMachineId(byIdentity(device, "Ada Lovelace"))).toBeNull();
    expect(starterMachineId(by({ via: "key" }))).toBeNull();
  });

  it("says a paused session waits on its machine, when that is why", () => {
    expect(pausedSentence(byIdentity({ paused: true }))).toBe(
      "Paused: ci-runner is paused. It works again when it is turned on.",
    );
    expect(pausedSentence(byIdentity({ ...device, paused: true }))).toBe(
      "Paused: ada-mbp is paused. It works again when it is turned on.",
    );
  });

  it("says a paused session waits on the device's person, when the device is on", () => {
    expect(pausedSentence(byIdentity(device, "Ada Lovelace"))).toBe(
      "Paused: Ada Lovelace can no longer use this vault. It works again when they can.",
    );
    expect(pausedSentence(byIdentity(device))).toBe(
      "Paused: the person of ada-mbp can no longer use this vault. It works again when they can.",
    );
  });

  it("says ending does not stop a machine or device that can start another", () => {
    expect(starterNote(byIdentity())).toBe(
      "It was started by ci-runner, which can start another. To stop that, pause the machine.",
    );
    expect(starterNote(byIdentity(device, "Ada Lovelace"))).toBe(
      "It was started by ada-mbp, which can start another. To stop that, sign the device out.",
    );
  });

  it("says nothing of a machine that is gone, or paused", () => {
    expect(starterNote(byIdentity({ deleted: true }))).toBeNull();
    // Paused: it starts nothing, and there is nothing left to pause.
    expect(starterNote(byIdentity({ paused: true }))).toBeNull();
    expect(starterNote(by({ via: "identity" }))).toBeNull();
  });
});

describe("startedByWords", () => {
  it("names a person, a device with its person, a machine, or a removed account", () => {
    const by = {
      via: "dashboard" as const,
      person: null,
      keyName: null,
      yourKey: null,
      identity: null,
      mcpApp: null,
    };
    const identity = { id: "i1", paused: false, deleted: false };
    expect(startedByWords({ ...by, person: "Ada Example" })).toBe(
      "Started by Ada Example",
    );
    expect(
      startedByWords({
        ...by,
        via: "identity",
        person: "Ada Example",
        identity: { ...identity, name: "ada-mbp", kind: "device" },
      }),
    ).toBe("Started by ada-mbp, Ada Example's device");
    expect(
      startedByWords({
        ...by,
        via: "identity",
        identity: { ...identity, name: "ci-runner", kind: "machine" },
      }),
    ).toBe("Started by ci-runner");
    // Mid-sentence, so not the dashboard's capital A.
    expect(startedByWords(by)).toBe("Started by a removed account");
  });
});
