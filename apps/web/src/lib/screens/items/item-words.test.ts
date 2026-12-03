import { describe, expect, it } from "vitest";
import { V2ApiError } from "@/lib/api/v2-client";
import type { Item } from "@/lib/api/v2-items";
import {
  KIND_WORDS,
  dayOf,
  deleteItemWarning,
  destroyItemWarning,
  lastUsedWords,
  purgeWords,
  sortedItems,
  stateWords,
  summaryWords,
  unusedFlag,
  worksOn,
} from "./item-words";
import { itemWriteProblem } from "./item-writes";
import { isNotYours, requestIdOf, retryUnlessRefused } from "../refusals";

type Summary = Item["permissionSummary"];
const summary = (
  item: Summary["item"],
  allow = 0,
  ask = 0,
  never = 0,
): Summary => ({ item, allow, ask, never });

const API_SENTENCE = "A policy rule names this key. Remove it from the rule.";
const refusal = (status: number) =>
  new V2ApiError({
    status,
    code: null,
    message: API_SENTENCE,
    details: [],
    requestId: "req-1",
  });

describe("the permission summary of a list row", () => {
  it("a key says its one level", () => {
    expect(summaryWords(summary("allow"))).toEqual({
      tone: "allow",
      text: "Always allowed",
    });
    expect(summaryWords(summary("ask"))).toEqual({
      tone: "ask",
      text: "Needs approval",
    });
    expect(summaryWords(summary("never"))).toEqual({
      tone: "off",
      text: "Off for agents",
    });
    expect(summaryWords(summary(null))).toEqual({
      tone: "unset",
      text: "Not set",
    });
  });

  it("an app whose tools agree says so, with the count", () => {
    expect(summaryWords(summary("allow", 12))).toEqual({
      tone: "allow",
      text: "All 12 tools allowed",
    });
    expect(summaryWords(summary("ask", 0, 5))).toEqual({
      tone: "ask",
      text: "All 5 tools need approval",
    });
    expect(summaryWords(summary("ask", 0, 1)).text).toBe(
      "Its 1 tool needs approval",
    );
    expect(summaryWords(summary("allow", 1)).text).toBe("Its 1 tool allowed");
  });

  it("an app that is off is told apart from one whose tools are all refused", () => {
    expect(summaryWords(summary("never", 0, 0, 9))).toEqual({
      tone: "off",
      text: "Off for agents",
    });
    // Other requests still get through: that is not "off".
    expect(summaryWords(summary("ask", 0, 0, 9))).toEqual({
      tone: "never",
      text: "No tool allowed",
    });
    expect(summaryWords(summary(null, 0, 0, 9)).text).toBe("No tool allowed");
  });

  it("a mix lists each count that is not zero, in words", () => {
    expect(summaryWords(summary("ask", 12, 3, 2))).toEqual({
      tone: "mixed",
      text: "12 allowed, 3 need approval, 2 never",
    });
    expect(summaryWords(summary("ask", 4, 0, 1)).text).toBe(
      "4 allowed, 1 never",
    );
    expect(summaryWords(summary("ask", 0, 2, 1)).text).toBe(
      "2 need approval, 1 never",
    );
  });
});

describe("the words for an item", () => {
  it("names each kind and each state that needs a word", () => {
    expect(KIND_WORDS).toEqual({
      app: "Connected app",
      api_key: "API key",
      llm_key: "LLM key",
    });
    expect(stateWords("ready")).toBeNull();
    expect(stateWords("reauth_required")).toBe("Sign in again");
    expect(stateWords("disconnected")).toBe("Disconnected");
  });

  it("lists two hosts and counts the rest", () => {
    expect(worksOn([])).toBe("No host");
    expect(worksOn(["api.stripe.com"])).toBe("api.stripe.com");
    expect(worksOn(["a.com", "b.com"])).toBe("a.com, b.com");
    expect(worksOn(["a.com", "b.com", "c.com", "d.com"])).toBe(
      "a.com, b.com and 2 more",
    );
  });

  it("shows a day, and nothing for a time it cannot read", () => {
    expect(dayOf("2026-11-01T10:00:00.000Z")).toMatch(/2026/);
    expect(dayOf("not a date")).toBe("");
  });

  it("the delete warning names the vault and how many agents lose the item", () => {
    expect(deleteItemWarning("Engineering", 3)).toBe(
      "The 3 agents on Engineering lose it on the next request. You can restore it from Recently deleted for 30 days.",
    );
    expect(deleteItemWarning("Engineering", 1)).toBe(
      "The 1 agent on Engineering loses it on the next request. You can restore it from Recently deleted for 30 days.",
    );
    expect(deleteItemWarning("Engineering", 0)).toBe(
      "No agent is connected to Engineering, so none loses it. You can restore it from Recently deleted for 30 days.",
    );
    // The vault could not be read: still a true sentence, with no number.
    expect(deleteItemWarning(null, null)).toBe(
      "Agents on its vault lose it on the next request. You can restore it from Recently deleted for 30 days.",
    );
  });

  it("says when a deleted item goes for good, in days, and today once it is due", () => {
    const now = new Date("2026-11-27T12:00:00Z");
    const day = (iso: string) => dayOf(iso);
    expect(purgeWords("2026-12-03T12:00:00.000Z", now)).toBe(
      `Deleted forever on ${day("2026-12-03T12:00:00.000Z")} (in 6 days)`,
    );
    expect(purgeWords("2026-11-28T08:00:00.000Z", now)).toBe(
      `Deleted forever on ${day("2026-11-28T08:00:00.000Z")} (in 1 day)`,
    );
    // Due or past: the daily job may not have run yet.
    expect(purgeWords("2026-11-26T08:00:00.000Z", now)).toBe(
      `Deleted forever on ${day("2026-11-26T08:00:00.000Z")} (today)`,
    );
    expect(purgeWords(null, now)).toBe("");
    expect(purgeWords("not a date", now)).toBe("");
  });

  it("the Delete forever warning says it cannot be restored", () => {
    expect(destroyItemWarning("k")).toBe(
      "k is removed for good, with its earlier values and its permissions. It cannot be restored. This cannot be undone.",
    );
  });
});

describe("what a refused item write says", () => {
  const WRITES = [
    "move",
    "delete",
    "permissions",
    "restore",
    "destroy",
  ] as const;
  const STATUSES = [400, 401, 403, 404, 409, 410, 422, 429, 500, 503];

  it("never shows the API's own sentence, for any write and status", () => {
    for (const write of WRITES) {
      for (const status of STATUSES) {
        for (const asks of [false, true]) {
          const { message } = itemWriteProblem(refusal(status), write, {
            asks,
          });
          expect(message).not.toContain("policy rule");
          expect(message.length).toBeGreaterThan(10);
        }
      }
    }
  });

  it("explains a refused restore and destroy, by status", () => {
    expect(itemWriteProblem(refusal(409), "restore").message).toBe(
      "This vault already has an item with this name. Rename that item, then restore this one.",
    );
    expect(itemWriteProblem(refusal(403), "restore").message).toBe(
      "Not restored. Either you may not change this vault, or this organization has reached its limit of items.",
    );
    expect(itemWriteProblem(refusal(409), "destroy").message).toBe(
      "This item was restored, so it was not deleted forever.",
    );
    for (const write of ["restore", "destroy"] as const) {
      expect(itemWriteProblem(refusal(404), write).message).toBe(
        "This item is no longer in Recently deleted. It was restored or deleted forever.",
      );
    }
    expect(itemWriteProblem(refusal(403), "destroy").message).toBe(
      "You do not have permission to change this item.",
    );
  });

  it("explains a move that the API refuses, by status", () => {
    expect(itemWriteProblem(refusal(403), "move").message).toBe(
      "You do not have permission to move this item to that vault.",
    );
    expect(itemWriteProblem(refusal(404), "move").message).toBe(
      "This item, or the vault you picked, no longer exists.",
    );
    expect(itemWriteProblem(refusal(409), "move").message).toMatch(
      /already has an item with this name, or a rule names this key/,
    );
    expect(itemWriteProblem(refusal(422), "move").message).toMatch(
      /connected app cannot be moved/,
    );
  });

  it("names both reasons for a 403 on a save that asks for approval, one otherwise", () => {
    expect(
      itemWriteProblem(refusal(403), "permissions", { asks: true }).message,
    ).toMatch(/"Needs approval" is not available/);
    expect(
      itemWriteProblem(refusal(403), "permissions", { asks: false }).message,
    ).toBe("You do not have permission to change this item.");
    expect(itemWriteProblem(refusal(403), "delete").message).toBe(
      "You do not have permission to change this item.",
    );
  });

  it("a failed save says the changes are kept", () => {
    expect(itemWriteProblem(refusal(500), "permissions").message).toBe(
      "Could not save. Your changes are still here. Try again.",
    );
  });

  it("gives the request id only for a failure it cannot explain", () => {
    for (const write of WRITES) {
      expect(itemWriteProblem(refusal(403), write).requestId).toBeNull();
      expect(itemWriteProblem(refusal(404), write).requestId).toBeNull();
      expect(itemWriteProblem(refusal(500), write).requestId).toBe("req-1");
      // A dropped connection has no id to give.
      expect(itemWriteProblem(new TypeError("fetch"), write)).toEqual({
        message: expect.stringMatching(/Try again\.$/),
        requestId: null,
      });
    }
    // A status this write does not explain falls through to the plain line.
    expect(itemWriteProblem(refusal(409), "delete").requestId).toBe("req-1");
    expect(itemWriteProblem(refusal(422), "delete").requestId).toBe("req-1");
    expect(itemWriteProblem(refusal(409), "permissions").requestId).toBe(
      "req-1",
    );
  });
});

describe("a refused read", () => {
  it("403 and 404 are one picture, and nothing else is", () => {
    expect(isNotYours(refusal(403))).toBe(true);
    expect(isNotYours(refusal(404))).toBe(true);
    for (const status of [400, 401, 409, 422, 429, 500, 503])
      expect(isNotYours(refusal(status))).toBe(false);
    expect(isNotYours(new TypeError("fetch"))).toBe(false);
  });

  it("gives the request id of an API refusal only", () => {
    expect(requestIdOf(refusal(500))).toBe("req-1");
    expect(requestIdOf(new TypeError("fetch"))).toBeNull();
  });

  it("tries once more for a server error or a dropped call, never for a refusal", () => {
    expect(retryUnlessRefused(0, refusal(500))).toBe(true);
    expect(retryUnlessRefused(0, refusal(503))).toBe(true);
    expect(retryUnlessRefused(0, new TypeError("fetch"))).toBe(true);
    expect(retryUnlessRefused(1, refusal(500))).toBe(false);
    for (const status of [400, 401, 403, 404, 409, 422, 429])
      expect(retryUnlessRefused(0, refusal(status))).toBe(false);
  });
});

describe("the unused flag", () => {
  const NOW = new Date("2026-11-26T12:00:00.000Z");
  const daysAgo = (n: number) =>
    new Date(NOW.getTime() - n * 24 * 60 * 60 * 1000).toISOString();

  it("flags an item last used 90 days ago or more", () => {
    const item = { createdAt: daysAgo(400), lastUsedAt: daysAgo(90) };
    expect(unusedFlag(item, NOW)).toBe("Not used in 90 days");
    expect(unusedFlag({ ...item, lastUsedAt: daysAgo(89) }, NOW)).toBeNull();
  });

  it("never flags a new item that was never used", () => {
    expect(
      unusedFlag({ createdAt: daysAgo(3), lastUsedAt: null }, NOW),
    ).toBeNull();
    expect(
      unusedFlag({ createdAt: daysAgo(30), lastUsedAt: null }, NOW),
    ).toBeNull();
  });

  it("flags an item never used since it was added 90 days ago", () => {
    expect(unusedFlag({ createdAt: daysAgo(120), lastUsedAt: null }, NOW)).toBe(
      "Not used in 90 days",
    );
  });

  it("says Never for an item with no use", () => {
    expect(lastUsedWords(null)).toBe("Never");
    expect(lastUsedWords("not a date")).toBe("");
  });
});

describe("sortedItems", () => {
  const row = (
    id: string,
    kind: Item["kind"],
    name: string,
    service: string | null = null,
  ) => ({ id, kind, name, service });

  it("puts apps first, then LLM keys, then API keys; by service, then name, ignoring case", () => {
    const sorted = sortedItems([
      row("1", "api_key", "zebra"),
      row("2", "llm_key", "Zed", "openai"),
      row("3", "app", "Slack", "slack"),
      row("4", "api_key", "Alpha"),
      row("5", "app", "gitHub", "github"),
      row("6", "llm_key", "claude 2", "anthropic"),
      row("7", "llm_key", "Claude 1", "anthropic"),
      row("8", "api_key", "Mid", "stripe"),
    ]);
    expect(sorted.map((r) => r.name)).toEqual([
      "gitHub",
      "Slack",
      "Claude 1",
      "claude 2",
      "Zed",
      "Mid",
      "Alpha",
      "zebra",
    ]);
  });

  it("keeps two items of one name in one order whatever the page's order, and leaves the page as it was", () => {
    const a = row("a", "api_key", "Key");
    const b = row("b", "api_key", "Key");
    const page = [b, a];
    expect(sortedItems(page)).toEqual([a, b]);
    expect(sortedItems([a, b])).toEqual([a, b]);
    expect(page).toEqual([b, a]);
  });
});
