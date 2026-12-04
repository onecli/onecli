import { describe, expect, it } from "vitest";
import {
  agentWords,
  daysBounds,
  fromOf,
  providerWords,
  rangeLabel,
  requestWords,
  resultWords,
  shortId,
  statusTone,
  steppedIn,
  timeSpanFrom,
  waitedFor,
} from "./activity-words";
import { activityHref, logHref, vaultActivityHref } from "./log-href";

describe("how long a request has waited", () => {
  const now = Date.parse("2026-11-27T15:00:00.000Z");
  it("says how long a request has waited", () => {
    expect(waitedFor("2026-11-27T14:56:00.000Z", now)).toBe("4 min");
    expect(waitedFor("2026-11-27T12:00:00.000Z", now)).toBe("3 h");
    expect(waitedFor("2026-11-27T14:59:59.000Z", now)).toBe("just now");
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

  it("shortens ids, and names a removed agent by its short id", () => {
    expect(shortId("abc")).toBe("abc");
    expect(shortId("abcdefghijk")).toBe("abcdefgh…");
    expect(agentWords({ agentName: "Bot", agentId: "a1" })).toBe("Bot");
    expect(agentWords({ agentName: null, agentId: "abcdefghijk" })).toBe(
      "Removed agent abcdefgh…",
    );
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
  it("pins a relative span to now, so ?time= never shows all time", () => {
    expect(activityHref("o1", { time: "day" }, now)).toBe(
      "/o/o1/activity?time=day&from=2026-11-25T12%3A00%3A00.000Z",
    );
  });
  it("links a range of days with both ends, and drops empty filters", () => {
    expect(
      activityHref("o1", {
        vault: null,
        agent: "a1",
        days: { first: "2026-11-26" },
      }),
    ).toBe(
      "/o/o1/activity?agent=a1&time=range&from=2026-11-26T00%3A00%3A00.000Z&to=2026-11-26T23%3A59%3A59.999Z",
    );
    expect(activityHref("o1")).toBe("/o/o1/activity");
  });
  it("narrows a vault's Activity tab the same way", () => {
    expect(
      vaultActivityHref("o1", "v1", { days: { first: "2026-11-26" } }),
    ).toBe(
      "/o/o1/v/v1?tab=activity&time=range&from=2026-11-26T00%3A00%3A00.000Z&to=2026-11-26T23%3A59%3A59.999Z",
    );
  });
});

describe("logHref", () => {
  const current = new URLSearchParams("tab=activity&result=blocked&cursor=c2");

  it("keeps other params, and a filter change drops the cursor", () => {
    expect(logHref("/o/o1/v/v1", current, { agent: "a 1" })).toBe(
      "/o/o1/v/v1?tab=activity&result=blocked&agent=a+1",
    );
  });

  it("a page change keeps the filters", () => {
    expect(logHref("/o/o1/v/v1", current, { cursor: "c3" })).toBe(
      "/o/o1/v/v1?tab=activity&result=blocked&cursor=c3",
    );
  });

  it("an empty change removes its key", () => {
    expect(
      logHref("/x", new URLSearchParams("result=blocked"), { result: null }),
    ).toBe("/x");
  });
});
