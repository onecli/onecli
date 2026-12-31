import { describe, expect, it } from "vitest";
import {
  actionWords,
  ANSWER_DONE,
  ANSWERED_LINE,
  answerDone,
  inVault,
  moreWaiting,
  newRequestShowsHere,
  nothingWaitingWords,
  readsAsTime,
  secondsLeft,
  startedByWords,
  timeLeftWords,
} from "./approve-words";
import * as words from "./approve-words";

describe("how long a request has left", () => {
  const NOW = Date.parse("2026-12-17T10:00:00.000Z");
  const at = (ms: number) => new Date(NOW + ms).toISOString();

  it.each([
    [180_000, 180, "3 min 0 s left"],
    [161_000, 161, "2 min 41 s left"],
    // A part of a second still counts as that second.
    [160_001, 161, "2 min 41 s left"],
    [60_000, 60, "1 min 0 s left"],
    [59_999, 60, "1 min 0 s left"],
    [41_000, 41, "41 s left"],
    [1_000, 1, "1 s left"],
    [1, 1, "1 s left"],
  ])("%i ms left is %i seconds, read %j", (left, seconds, read) => {
    expect(secondsLeft(at(left), null, NOW)).toBe(seconds);
    expect(timeLeftWords(seconds)).toBe(read);
  });

  it.each([0, -1, -60_000])(
    "%i ms left: the count is spent, and the line says the request is about to run out",
    (left) => {
      expect(secondsLeft(at(left), null, NOW)).toBe(0);
      expect(secondsLeft(at(left), at(left - 180_000), NOW)).toBe(0);
    },
  );

  it("reads a spent count as about to run out, never as over", () => {
    expect(timeLeftWords(0)).toBe("About to run out");
    expect(timeLeftWords(-5)).toBe("About to run out");
    expect(words.ABOUT_TO_RUN_OUT).toBe("About to run out");
  });

  it("never counts more than the hold's own length", () => {
    // Held for 180 seconds. This device's clock is 10 minutes slow, so
    // the end looks 13 minutes away.
    expect(secondsLeft(at(780_000), at(600_000), NOW)).toBe(180);
    // A clock that is right, 19 seconds in: the real count.
    expect(secondsLeft(at(161_000), at(-19_000), NOW)).toBe(161);
    // Just held, to the millisecond.
    expect(secondsLeft(at(180_000), at(0), NOW)).toBe(180);
    // A clock a little slow: the hold's length, not a second more.
    expect(secondsLeft(at(185_000), at(5_000), NOW)).toBe(180);
  });

  it("counts by the end alone when the start cannot be read or makes no hold", () => {
    expect(secondsLeft(at(41_000), null, NOW)).toBe(41);
    expect(secondsLeft(at(41_000), "once", NOW)).toBe(41);
    // An end before its own start is no hold to cap by.
    expect(secondsLeft(at(41_000), at(60_000), NOW)).toBe(41);
    expect(secondsLeft(at(41_000), at(41_000), NOW)).toBe(41);
  });

  it("counts nothing for a request with no end it can read", () => {
    expect(readsAsTime(null)).toBe(false);
    expect(readsAsTime("soon")).toBe(false);
    expect(readsAsTime(at(0))).toBe(true);
  });
});

describe("what the request does", () => {
  it("is the API's own line when it gives one", () => {
    expect(actionWords({ action: "Create refund" })).toBe("Create refund");
  });

  it.each([null, "", "   "])("is the plain words for %j", (action) => {
    expect(actionWords({ action })).toBe("Send a request");
  });
});

describe("the sentences built from a value", () => {
  it("names the vault", () => {
    expect(inVault("Research")).toBe("In vault Research");
  });

  it("says who started the session: a person, a device with its person, a machine, or a removed account", () => {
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

  it("counts what waits after this one, and says nothing after the last", () => {
    expect(moreWaiting(2)).toBe("2 more waiting after this one");
    expect(moreWaiting(1)).toBe("1 more waiting after this one");
    expect(moreWaiting(0)).toBeNull();
    expect(moreWaiting(-1)).toBeNull();
  });

  it("names the session where the page keeps looking", () => {
    expect(newRequestShowsHere("scout")).toBe(
      "New requests from scout appear here.",
    );
  });

  it("names the session that has nothing waiting", () => {
    expect(nothingWaitingWords("scout")).toBe(
      "scout has no requests waiting for you. New ones appear here. A request that runs out before you answer is not sent, so ask the agent to try again.",
    );
  });
});

describe("the fixed words", () => {
  it("say what happened after each answer", () => {
    expect(ANSWERED_LINE).toEqual({
      approved: "Previous request approved.",
      denied: "Previous request denied.",
      command_approved: "Command approved.",
      command_approved_sent: "Command approved.",
    });
    expect(ANSWER_DONE).toEqual({
      approved: {
        title: "Request approved",
        words: "The call goes ahead. You can close this tab.",
      },
      denied: {
        title: "Request denied",
        words: "The call was not sent. You can close this tab.",
      },
    });
    expect(answerDone("approved", "scout")).toBe(ANSWER_DONE.approved);
    expect(answerDone("denied", "scout")).toBe(ANSWER_DONE.denied);
    // A command approved on a kept request sent nothing: the agent, by
    // name, runs it again.
    expect(answerDone("command_approved", "scout")).toEqual({
      title: "Command approved",
      words: "scout can run it once. Nothing was sent yet.",
    });
    // On a request that waits on its connection, that request goes out.
    expect(answerDone("command_approved_sent", "scout")).toEqual({
      title: "Command approved",
      words: "scout can finish this run of it. This request goes out now.",
    });
  });

  it("are the work order's, word for word", () => {
    expect(words.ONLY_WHAT_YOU_EXPECT).toBe(
      "Approve only what you expect this agent to do.",
    );
    expect(words.NOTHING_WAITING).toBe("Nothing is waiting");
    expect(words.NO_LONGER_WAITING).toBe(
      "That request is no longer waiting. It ran out, or someone answered it.",
    );
    expect(words.COULD_NOT_CHECK).toBe("Could not check for requests.");
    expect(words.OPEN_IN_ONECLI).toBe("Open in OneCLI");
    expect(words.NOT_AVAILABLE).toEqual({
      title: "This page is not available",
      words:
        "It may belong to another account. Sign in with the account that uses this vault, or ask whoever sent you the link.",
    });
    expect(words.SESSION_ENDED).toEqual({
      title: "This agent session has ended",
      words: "It can ask for nothing more.",
    });
  });

  it("have no em dash and no title case", () => {
    const said = (value: unknown): string[] =>
      typeof value === "string"
        ? [value]
        : typeof value === "object" && value !== null
          ? Object.values(value).flatMap(said)
          : [];
    const all = [
      ...said(Object.values(words).filter((v) => typeof v !== "function")),
      newRequestShowsHere("x"),
      nothingWaitingWords("x"),
      timeLeftWords(161),
    ];
    expect(all.length).toBeGreaterThan(15);
    for (const sentence of all) {
      expect(sentence, sentence).not.toMatch(/[\u2014\u2013]/);
      // Sentence case: after the first word only OneCLI is capitalised.
      for (const part of sentence.split(/[.:]\s+/))
        expect(
          part
            .split(" ")
            .slice(1)
            .join(" ")
            .replace(/OneCLI/g, ""),
          sentence,
        ).not.toMatch(/[A-Z]/);
    }
  });
});
