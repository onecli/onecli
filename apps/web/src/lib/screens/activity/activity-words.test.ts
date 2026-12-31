import { describe, expect, it } from "vitest";
import {
  answererWords,
  sessionWords,
  daysBounds,
  fromOf,
  providerWords,
  rangeLabel,
  repeatedNames,
  requestWords,
  outcomeVariant,
  outcomeWords,
  resultWords,
  shortId,
  statusTone,
  steppedIn,
  timeSpanFrom,
  namesTwoSessionsShare,
  waitedAgo,
  waitedFor,
  type ApprovalOutcome,
} from "./activity-words";
import { activityHref, logHref, vaultActivityHref } from "./log-href";

describe("how long a request has waited", () => {
  const now = Date.parse("2026-11-27T15:00:00.000Z");
  it("says how long a request has waited", () => {
    expect(waitedFor("2026-11-27T14:56:00.000Z", now)).toBe("4 min");
    expect(waitedFor("2026-11-27T12:00:00.000Z", now)).toBe("3 h");
    expect(waitedFor("2026-11-27T14:59:59.000Z", now)).toBe("just now");
  });

  it("says it as time that passed, so it does not read as time left", () => {
    expect(waitedAgo("2026-11-27T14:56:00.000Z", now)).toBe("4 min ago");
    expect(waitedAgo("2026-11-27T14:59:59.000Z", now)).toBe("just now");
    expect(waitedAgo("soon", now)).toBe("");
  });
});

describe("who answered a held request", () => {
  it("is their name, marked once they left, and no name for a person who is gone", () => {
    expect(answererWords({ person: "Dana Levi", left: false })).toBe(
      "Dana Levi",
    );
    expect(answererWords({ person: "Dana Levi", left: true })).toBe(
      "Dana Levi (left)",
    );
    expect(answererWords({ person: null, left: true })).toBe("A former member");
  });
});

describe("the Provider and Status columns", () => {
  it("names an app of the catalogue with its icon, an LLM provider with its own, and else the host", () => {
    expect(
      providerWords(
        { provider: "github", host: "api.github.com" },
        { name: "GitHub", icon: "/icons/github.svg", darkIcon: null },
      ),
    ).toEqual({ name: "GitHub", icon: "/icons/github.svg", darkIcon: null });
    expect(
      providerWords({ provider: "anthropic", host: "api.anthropic.com" }, null)
        .name,
    ).toBe("Anthropic");
    expect(
      providerWords({ provider: "", host: "api.openai.com" }, null),
    ).toMatchObject({ name: "OpenAI", icon: "/icons/openai-mark.svg" });
    expect(
      providerWords({ provider: "", host: "chatgpt.com" }, null).name,
    ).toBe("OpenAI");
    // Nothing names it: the host, with no default port, and no raw id.
    expect(
      providerWords(
        { provider: "some_opaque_id", host: "internal.example.com:443" },
        null,
      ),
    ).toEqual({ name: "internal.example.com", icon: null, darkIcon: null });
  });
  it("recognizes a service icon with a default port but keeps a custom port visible", () => {
    expect(
      providerWords({ provider: "", host: "api.openai.com:443" }, null),
    ).toMatchObject({ name: "OpenAI", icon: "/icons/openai-mark.svg" });
    expect(
      providerWords({ provider: "", host: "api.openai.com:8443" }, null),
    ).toMatchObject({ name: "api.openai.com:8443", icon: null });
  });

  it("colours a status by its class", () => {
    expect(statusTone(200)).toBe("ok");
    expect(statusTone(204)).toBe("ok");
    expect(statusTone(301)).toBe("other");
    expect(statusTone(404)).toBe("client");
    expect(statusTone(429)).toBe("client");
    expect(statusTone(500)).toBe("server");
    expect(statusTone(0)).toBe("other");
  });
});

describe("activity words", () => {
  it("names each result, and an older row's missing one", () => {
    expect(resultWords("allowed")).toBe("Allowed");
    expect(resultWords("rate_limited")).toBe("Rate limited");
    expect(resultWords("approval")).toBe("Asked for approval");
    expect(resultWords(null)).toBe("Not recorded");
  });

  it("says how a held request ended, and that it asked while that is not known", () => {
    const held = (approval: ApprovalOutcome | null) =>
      outcomeWords({ result: "approval", approval });
    expect(held("approved")).toBe("Approved");
    expect(held("denied")).toBe("Denied");
    expect(held("expired")).toBe("Ran out");
    expect(held("cancelled")).toBe("Cancelled");
    expect(held(null)).toBe("Asked for approval");
  });

  it("words every other result as before, whatever the row says of an approval", () => {
    for (const approval of [
      "approved",
      "denied",
      "expired",
      "cancelled",
      null,
    ] as const) {
      expect(outcomeWords({ result: "allowed", approval })).toBe("Allowed");
      expect(outcomeWords({ result: "blocked", approval })).toBe("Blocked");
      expect(outcomeWords({ result: "rate_limited", approval })).toBe(
        "Rate limited",
      );
      expect(outcomeWords({ result: null, approval })).toBe("Not recorded");
    }
  });

  it("colours a held request by how it ended: approved as allowed, denied as blocked, the rest (ran out, cancelled, not known) as asked", () => {
    const held = (approval: ApprovalOutcome | null) =>
      outcomeVariant({ result: "approval", approval });
    expect(held("approved")).toBe("allow");
    expect(held("denied")).toBe("never");
    expect(held("expired")).toBe("ask");
    expect(held("cancelled")).toBe("ask");
    expect(held(null)).toBe("ask");
  });

  it("colours every other result as before, whatever the row says of an approval", () => {
    for (const approval of [
      "approved",
      "denied",
      "expired",
      "cancelled",
      null,
    ] as const) {
      expect(outcomeVariant({ result: "blocked", approval })).toBe("never");
      expect(outcomeVariant({ result: "rate_limited", approval })).toBe("ask");
    }
  });

  it("says the gateway stepped in only when it blocked, held or rate limited", () => {
    expect(steppedIn("blocked")).toBe(true);
    expect(steppedIn("approval")).toBe(true);
    expect(steppedIn("rate_limited")).toBe(true);
    expect(steppedIn("allowed")).toBe(false);
    expect(steppedIn(null)).toBe(false);
  });

  it("writes the request without a query string, as the route gives it", () => {
    expect(
      requestWords({ method: "POST", host: "api.x.com", path: "/v1/a" }),
    ).toBe("POST api.x.com/v1/a");
  });

  it("shortens ids, and names a removed session by its short id", () => {
    expect(shortId("abc")).toBe("abc");
    expect(shortId("abcdefghijk")).toBe("abcdefgh…");
    expect(sessionWords({ sessionName: "Bot", sessionId: "a1" })).toBe("Bot");
    expect(sessionWords({ sessionName: null, sessionId: "abcdefghijk" })).toBe(
      "Removed session abcdefgh…",
    );
  });

  it("finds the names that repeat, matched as they are shown", () => {
    expect([
      ...repeatedNames(["claude · laptop", "docs", "claude · laptop", "Docs"]),
    ]).toEqual(["claude · laptop"]);
    // A name three sessions share is one repeated name.
    expect([...repeatedNames(["a", "a", "a"])]).toEqual(["a"]);
    expect(repeatedNames([]).size).toBe(0);
  });

  it("finds a name two sessions share, and not one session that asks twice", () => {
    const row = (sessionId: string | null, sessionName: string | null) => ({
      sessionId,
      sessionName,
    });
    expect([
      ...namesTwoSessionsShare([
        row("s1", "scout"),
        row("s2", "scout"),
        row("s3", "deploy"),
        row("s3", "deploy"),
        row(null, "gone"),
        row(null, "gone"),
        row("s4", null),
      ]),
    ]).toEqual(["scout"]);
  });

  it("reads the time span, and an unknown one is any time", () => {
    expect(timeSpanFrom("week")).toBe("week");
    expect(timeSpanFrom("toString")).toBe("any");
    expect(timeSpanFrom(null)).toBe("any");
  });

  it("puts a span's start before now", () => {
    const now = Date.parse("2026-11-26T12:00:00.000Z");
    expect(fromOf("any", now)).toBeNull();
    expect(fromOf("day", now)).toBe("2026-11-25T12:00:00.000Z");
    expect(fromOf("month", now)).toBe("2026-10-27T12:00:00.000Z");
    expect(fromOf("range", now)).toBeNull();
  });

  it("bounds whole UTC days, and names them", () => {
    expect(daysBounds("2026-11-26")).toEqual({
      from: "2026-11-26T00:00:00.000Z",
      to: "2026-11-26T23:59:59.999Z",
    });
    const { from, to } = daysBounds("2026-11-24", "2026-11-27");
    expect(to).toBe("2026-11-27T23:59:59.999Z");
    expect(rangeLabel(from, to)).toBe("24 Nov to 27 Nov");
    expect(
      rangeLabel("2026-11-26T00:00:00.000Z", "2026-11-26T23:59:59.999Z"),
    ).toBe("26 Nov");
    expect(rangeLabel(null, null)).toBe("Chosen days");
    expect(timeSpanFrom("range")).toBe("range");
  });
});

describe("activityHref", () => {
  const now = Date.parse("2026-11-26T12:00:00.000Z");
  it("opens the filter's vault, and pins a relative span to now, so ?time= never shows all time", () => {
    expect(activityHref("o1", { vault: "v1", time: "day" }, now)).toBe(
      "/o/o1/usage/activity?vault=v1&time=day&from=2026-11-25T12%3A00%3A00.000Z",
    );
  });
  it("links a range of days with both ends, and drops empty filters", () => {
    expect(
      activityHref("o1", {
        vault: "v1",
        session: "a1",
        result: null,
        days: { first: "2026-11-26" },
      }),
    ).toBe(
      "/o/o1/usage/activity?vault=v1&session=a1&time=range&from=2026-11-26T00%3A00%3A00.000Z&to=2026-11-26T23%3A59%3A59.999Z",
    );
    expect(activityHref("o1", { vault: "v1" })).toBe(
      "/o/o1/usage/activity?vault=v1",
    );
  });
  it("with no vault, opens the log of every vault", () => {
    expect(activityHref("o1")).toBe("/o/o1/usage/activity");
    expect(activityHref("o1", { vault: null, session: "a1" })).toBe(
      "/o/o1/usage/activity?session=a1",
    );
    expect(activityHref("o1", { vault: "", time: "day" }, now)).toBe(
      "/o/o1/usage/activity?time=day&from=2026-11-25T12%3A00%3A00.000Z",
    );
  });
  it("narrows a vault's Activity the same way", () => {
    expect(
      vaultActivityHref("o1", "v1", { days: { first: "2026-11-26" } }),
    ).toBe(
      "/o/o1/usage/activity?vault=v1&time=range&from=2026-11-26T00%3A00%3A00.000Z&to=2026-11-26T23%3A59%3A59.999Z",
    );
  });
});

describe("logHref", () => {
  const current = new URLSearchParams("result=blocked&cursor=c2");

  it("keeps other params, and a filter change drops the cursor", () => {
    expect(logHref("/o/o1/v/v1/activity", current, { session: "a 1" })).toBe(
      "/o/o1/v/v1/activity?result=blocked&session=a+1",
    );
  });

  it("a page change keeps the filters", () => {
    expect(logHref("/o/o1/v/v1/activity", current, { cursor: "c3" })).toBe(
      "/o/o1/v/v1/activity?result=blocked&cursor=c3",
    );
  });

  it("an empty change removes its key", () => {
    expect(
      logHref("/x", new URLSearchParams("result=blocked"), { result: null }),
    ).toBe("/x");
  });
});

describe("logHref under a prefix", () => {
  it("keeps a log drawn over another list apart from that list's page", () => {
    const current = new URLSearchParams("cursor=c2&open=s1&logCursor=a1");
    // A filter drops the log's own cursor, never the list's.
    expect(logHref("/sessions", current, { result: "blocked" }, "log")).toBe(
      "/sessions?cursor=c2&open=s1&logResult=blocked",
    );
    expect(logHref("/sessions", current, { cursor: "a2" }, "log")).toBe(
      "/sessions?cursor=c2&open=s1&logCursor=a2",
    );
  });
});
