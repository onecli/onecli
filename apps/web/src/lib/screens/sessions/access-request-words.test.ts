import { describe, expect, it } from "vitest";
import type { App } from "@/lib/api/v2-apps";
import {
  addStartFor,
  answerRefusalWords,
  asksFor,
  durationWords,
  servicesForWanted,
  wantedName,
} from "./access-request-words";

const APPS = [{ id: "github", name: "GitHub" }] as App[];

const service = (id: string, name: string, app: string | null, host = "") => ({
  id,
  name,
  app,
  hosts: host ? [host] : [],
});

describe("what a session asks for", () => {
  it("says a length of time in its two largest units", () => {
    expect(durationWords(30)).toBe("less than a minute");
    expect(durationWords(45 * 60)).toBe("45 minutes");
    expect(durationWords(3600)).toBe("1 hour");
    expect(durationWords(2 * 3600 + 30 * 60)).toBe("2 hours and 30 minutes");
    expect(durationWords(30 * 3600)).toBe("1 day and 6 hours");
    expect(durationWords(86400 + 3600 + 60)).toBe("1 day and 1 hour");
  });

  it("names a service of the vault, more time, or what the vault lacks", () => {
    expect(
      asksFor({
        kind: "service",
        service: { id: "s1", name: "Stripe live", kind: "api_key", app: null },
        wanted: null,
        moreSeconds: null,
      }),
    ).toBe("to use Stripe live");
    expect(
      asksFor({
        kind: "time",
        service: null,
        wanted: null,
        moreSeconds: 7200,
      }),
    ).toBe("for 2 hours more");
    expect(
      asksFor(
        { kind: "service", service: null, wanted: "github", moreSeconds: null },
        APPS,
      ),
    ).toBe("to use GitHub");
    expect(
      asksFor({
        kind: "service",
        service: null,
        wanted: null,
        moreSeconds: null,
      }),
    ).toBe("to use a service that is no longer in this vault");
  });

  it("names what is wanted by the catalogue, else as it was sent", () => {
    expect(wantedName("github", APPS)).toBe("GitHub");
    expect(wantedName("api.acme.test", APPS)).toBe("api.acme.test");
    expect(wantedName("github", undefined)).toBe("github");
  });

  it("starts Add service on the app, or on a key for the host", () => {
    expect(addStartFor("github", APPS)).toEqual({ app: "github" });
    expect(addStartFor("api.acme.test", APPS)).toEqual({
      host: "api.acme.test",
    });
    // Not in the catalogue and not a host: still an app's id.
    expect(addStartFor("linear", APPS)).toEqual({ app: "linear" });
  });

  // An LLM provider's keys are not apps: Add service must open their own
  // tab, and the card must name the provider as a person knows it.
  it("names an LLM provider, and starts Add service on the LLM key tab", () => {
    expect(wantedName("anthropic", APPS)).toBe("Anthropic");
    expect(wantedName("openai", undefined)).toBe("OpenAI");
    expect(addStartFor("anthropic", APPS)).toEqual({ llm: true });
    expect(addStartFor("openai", undefined)).toEqual({ llm: true });
  });

  it("finds every service of the vault that answers what was wanted, by name", () => {
    const services = [
      service("s2", "Zed GitHub", "github"),
      service("s1", "Acme GitHub", "github"),
      service("s3", "Acme API", null, "api.acme.test"),
    ];
    expect(servicesForWanted("github", services).map((s) => s.id)).toEqual([
      "s1",
      "s2",
    ]);
    expect(
      servicesForWanted("api.acme.test", services).map((s) => s.id),
    ).toEqual(["s3"]);
    expect(servicesForWanted("slack", services)).toEqual([]);
    expect(servicesForWanted("github", undefined)).toEqual([]);
  });

  it("leaves out what the session lists and a shared service nobody can be given", () => {
    const services = [
      service("s1", "Acme GitHub", "github"),
      service("s2", "Zed GitHub", "github"),
      { ...service("s4", "Old GitHub", "github"), shared: { usable: false } },
      { ...service("s5", "Team GitHub", "github"), shared: { usable: true } },
    ];
    expect(
      servicesForWanted("github", services, new Set(["s1"])).map((s) => s.id),
    ).toEqual(["s5", "s2"]);
  });

  it("says why an answer was refused", () => {
    expect(answerRefusalWords(409)).toMatch(/already answered/);
    expect(answerRefusalWords(404)).toMatch(/no longer here/);
    expect(answerRefusalWords(null)).toBe(
      "Could not answer the request. Try again.",
    );
  });
});
