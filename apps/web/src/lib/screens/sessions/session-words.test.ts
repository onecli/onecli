import { describe, expect, it } from "vitest";
import type { AgentSessionStartedBy } from "@/lib/api/v2-agent-sessions";
import {
  agoOf,
  endsLabel,
  isNotOver,
  starterNote,
  lastUsed,
  lastUsedFact,
  serviceCountLabel,
  sessionEndedAt,
  sessionKind,
  sessionLine,
  startedByLabel,
  starterIdentityId,
  pausedSentence,
  stateSentence,
  whereItRuns,
} from "./session-words";

const NOW = Date.parse("2026-12-07T12:00:00.000Z");

const by = (over: Partial<AgentSessionStartedBy>): AgentSessionStartedBy => ({
  via: "dashboard",
  person: "Ada Lovelace",
  keyName: null,
  yourKey: null,
  identity: null,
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
      "Runs on Boat",
    );
    expect(sessionLine({ kind: null, provider: null, runtime: null })).toBe("");
  });
});

describe("who started a session", () => {
  it("says the person and how", () => {
    expect(startedByLabel(by({}))).toBe("Ada Lovelace, in the dashboard");
    expect(startedByLabel(by({ via: "key", keyName: "ci-deploy" }))).toBe(
      "Ada Lovelace, with the key ci-deploy",
    );
    expect(startedByLabel(by({ via: "key" }))).toBe(
      "Ada Lovelace, with an API key",
    );
    expect(startedByLabel(by({ via: "request" }))).toBe(
      "Ada Lovelace approved its request",
    );
  });

  it("says onecli for the person's own login key", () => {
    expect(
      startedByLabel(
        by({
          via: "key",
          keyName: "onecli login",
          yourKey: { id: "k1", login: true, agentKind: null, live: true },
        }),
      ),
    ).toBe("Ada Lovelace, signed in with onecli");
  });

  it("says a removed account when the person is gone", () => {
    expect(startedByLabel(by({ person: null }))).toBe(
      "A removed account, in the dashboard",
    );
    expect(startedByLabel(by({ via: "key", person: null }))).toBe(
      "A removed account, with an API key",
    );
    expect(startedByLabel(by({ via: "request", person: null }))).toBe(
      "A removed account approved its request",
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
    ).toMatch(/14.*2026|2026.*14/);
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
    expect(stateSentence(paused)).toMatch(/^Ends /);
    expect(stateSentence({ ...paused, expiresAt: null })).toBe(
      "It has no end date.",
    );
  });

  it("says why a session is paused, with the starter's name or without", () => {
    expect(pausedSentence(by({}))).toBe(
      "Paused: Ada Lovelace can no longer use this vault. It works again when they can.",
    );
    expect(pausedSentence(by({ person: null }))).toBe(
      "Paused: the person who started it can no longer use this vault. It works again when they can.",
    );
  });

  it("a session that is over shows the day it stopped", () => {
    const ended = {
      status: "ended",
      endedAt: "2026-12-03T09:12:00.000Z",
      expiresAt: "2026-12-10T09:12:00.000Z",
    } as const;
    expect(sessionEndedAt(ended)).toBe("2026-12-03T09:12:00.000Z");
    expect(endsLabel(ended, NOW)).toMatch(/3.*2026|2026.*3/);
    const expired = {
      status: "expired",
      endedAt: null,
      expiresAt: "2026-12-05T09:12:00.000Z",
    } as const;
    expect(sessionEndedAt(expired)).toBe("2026-12-05T09:12:00.000Z");
    expect(
      sessionEndedAt({ status: "live", endedAt: null, expiresAt: null }),
    ).toBeNull();
  });

  it("says a session's state in one sentence", () => {
    expect(
      stateSentence({ status: "live", expiresAt: null, endedAt: null }),
    ).toBe("Live until someone ends it.");
    expect(
      stateSentence({
        status: "live",
        expiresAt: "2026-12-14T12:00:00.000Z",
        endedAt: null,
      }),
    ).toMatch(/^Live\. Ends .*2026.*\.$/);
    expect(
      stateSentence({
        status: "expired",
        expiresAt: "2026-12-05T09:12:00.000Z",
        endedAt: null,
      }),
    ).toMatch(/^Expired .*2026.*\.$/);
    expect(
      stateSentence({
        status: "ended",
        expiresAt: null,
        endedAt: "2026-12-03T09:12:00.000Z",
      }),
    ).toMatch(/^Ended .*2026.*\.$/);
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
    login: false,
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

describe("a session an identity started", () => {
  const identity = (
    over: Partial<NonNullable<AgentSessionStartedBy["identity"]>> = {},
  ) => ({
    id: "idn1",
    name: "ci-runner",
    kind: "vault" as const,
    paused: false,
    deleted: false,
    ...over,
  });
  const byIdentity = (
    over: Partial<NonNullable<AgentSessionStartedBy["identity"]>> = {},
    person: string | null = null,
  ) => by({ via: "identity", person, identity: identity(over) });
  const computer = { kind: "computer" as const, name: "ada-mbp" };

  it("names a vault's identity by its name alone", () => {
    expect(startedByLabel(byIdentity())).toBe("ci-runner");
  });

  it("names a computer with its person", () => {
    expect(startedByLabel(byIdentity(computer, "Ada Lovelace"))).toBe(
      "ada-mbp (Ada Lovelace)",
    );
    // The person's account is gone: the computer's name alone.
    expect(startedByLabel(byIdentity(computer))).toBe("ada-mbp");
  });

  it("keeps the name of a deleted identity, and says it is deleted", () => {
    expect(startedByLabel(byIdentity({ deleted: true }))).toBe(
      "ci-runner, deleted",
    );
  });

  it("says an identity when the answer names none", () => {
    expect(startedByLabel(by({ via: "identity", person: null }))).toBe(
      "An identity",
    );
  });

  it("links only to a vault's identity that is still there", () => {
    expect(starterIdentityId(byIdentity())).toBe("idn1");
    expect(starterIdentityId(byIdentity({ deleted: true }))).toBeNull();
    expect(starterIdentityId(byIdentity(computer, "Ada Lovelace"))).toBeNull();
    expect(starterIdentityId(by({ via: "key" }))).toBeNull();
  });

  it("says a paused session waits on its identity, when that is why", () => {
    expect(pausedSentence(byIdentity({ paused: true }))).toBe(
      "Paused: ci-runner is paused. It works again when it is turned on.",
    );
    expect(pausedSentence(byIdentity({ ...computer, paused: true }))).toBe(
      "Paused: ada-mbp is paused. It works again when it is turned on.",
    );
  });

  it("says a paused session waits on the computer's person, when the computer is on", () => {
    expect(pausedSentence(byIdentity(computer, "Ada Lovelace"))).toBe(
      "Paused: Ada Lovelace can no longer use this vault. It works again when they can.",
    );
    expect(pausedSentence(byIdentity(computer))).toBe(
      "Paused: the person of ada-mbp can no longer use this vault. It works again when they can.",
    );
  });

  it("says ending does not stop an identity that can start another", () => {
    expect(starterNote(byIdentity())).toBe(
      "It was started by ci-runner, which can start another. To stop that, pause the identity.",
    );
    expect(starterNote(byIdentity(computer, "Ada Lovelace"))).toBe(
      "It was started by ada-mbp, which can start another. To stop that, pause the computer.",
    );
  });

  it("says nothing of an identity that is gone, or paused", () => {
    expect(starterNote(byIdentity({ deleted: true }))).toBeNull();
    // Paused: it starts nothing, and there is nothing left to pause.
    expect(starterNote(byIdentity({ paused: true }))).toBeNull();
    expect(starterNote(by({ via: "identity" }))).toBeNull();
  });
});

describe("the header's last fact", () => {
  it("leaves out a fact with nothing to say", () => {
    expect(lastUsedFact({ status: "ended", lastUsedAt: null })).toBe("");
    expect(lastUsedFact({ status: "live", lastUsedAt: null })).toBe(
      "Never used",
    );
    expect(
      lastUsedFact(
        { status: "live", lastUsedAt: "2026-12-07T11:00:00.000Z" },
        NOW,
      ),
    ).toBe("Last used 1 hour ago");
  });
});
