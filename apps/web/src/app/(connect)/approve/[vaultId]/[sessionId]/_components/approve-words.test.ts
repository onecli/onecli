import { describe, expect, it } from "vitest";
import {
  ANSWER_DONE,
  ANSWERED_LINE,
  answerDone,
  newRequestShowsHere,
  nothingWaitingWords,
  requestPosition,
} from "./approve-words";
import * as words from "./approve-words";

describe("the sentences built from a value", () => {
  it("says which request this is, and counts nothing when it is the only one", () => {
    expect(requestPosition(1, 2)).toBe("Request 1 of 2");
    expect(requestPosition(2, 2)).toBe("Request 2 of 2");
    expect(requestPosition(1, 1)).toBe("A request is waiting");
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
      requestPosition(1, 2),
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
