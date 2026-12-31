import { describe, expect, it } from "vitest";
import { V2ApiError } from "@/lib/api/v2-client";
import type { Service } from "@/lib/api/v2-services";
import {
  KIND_WORDS,
  briefSummaryWords,
  dayOf,
  deleteServiceWarning,
  destroyServiceWarning,
  lastUsedWords,
  listedButNotGiven,
  notGrantedWords,
  otherAllNever,
  otherRowsOf,
  purgeWords,
  serviceSections,
  sortedServices,
  stateWords,
  summaryWords,
  unusedFlag,
  withProvider,
  worksOn,
} from "./service-words";
import { aSummary } from "./service-fixtures";
import { SERVICE_WRITES, serviceWriteProblem } from "./service-writes";
import { isNotYours, requestIdOf, retryUnlessRefused } from "../refusals";

type Summary = Service["permissionSummary"];
const summary = (
  service: Summary["service"],
  allow = 0,
  ask = 0,
  never = 0,
): Summary => aSummary({ service, allow, ask, never });

const API_SENTENCE = "A policy rule names this key. Remove it from the rule.";
const refusal = (status: number, details: V2ApiError["details"] = []) =>
  new V2ApiError({
    status,
    code: null,
    message: API_SENTENCE,
    details,
    requestId: "req-1",
  });

describe("the brief permission word of a picker row", () => {
  it.each([
    [summary("allow"), null],
    [summary("allow", 24), null],
    [summary("ask"), { tone: "ask", text: "Needs approval" }],
    [summary("allow", 0, 3), { tone: "ask", text: "Needs approval" }],
    [summary("allow", 20, 4), { tone: "mixed", text: "Some need approval" }],
    [summary("allow", 20, 0, 4), { tone: "mixed", text: "Partly allowed" }],
    [summary("allow", 0, 0, 3), { tone: "never", text: "No tool allowed" }],
    [summary("never"), { tone: "off", text: "Never" }],
    [summary(null), { tone: "unset", text: "Not set" }],
  ])("%j reads %j, with no count", (given, words) => {
    expect(briefSummaryWords(given)).toEqual(words);
  });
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
      text: "Never",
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
      text: "Never",
    });
    // Other requests still get through: that is not "off".
    expect(summaryWords(summary("ask", 0, 0, 9))).toEqual({
      tone: "never",
      text: "No tool allowed",
    });
    expect(summaryWords(summary(null, 0, 0, 9)).text).toBe("No tool allowed");
  });

  it("off needs other reads and other writes both at Never", () => {
    const off = { service: "never", never: 9 } as const;
    expect(summaryWords(aSummary(off))).toEqual({ tone: "off", text: "Never" });
    // The service's own level is the stricter of the two, so it reads
    // Never while other reads still get through: not off.
    const readsOpen = aSummary({ ...off, otherReads: "allow" });
    expect(summaryWords(readsOpen)).toEqual({
      tone: "never",
      text: "No tool allowed",
    });
    expect(otherAllNever(readsOpen)).toBe(false);
    expect(listedButNotGiven(readsOpen)).toBeNull();
  });

  it("a mix lists each count that is not zero, in words", () => {
    expect(summaryWords(summary("ask", 12, 3, 2))).toEqual({
      tone: "mixed",
      text: "12 allowed, 3 need approval, 2 blocked",
    });
    expect(summaryWords(summary("ask", 4, 0, 1)).text).toBe(
      "4 allowed, 1 blocked",
    );
    expect(summaryWords(summary("ask", 0, 2, 1)).text).toBe(
      "2 need approval, 1 blocked",
    );
  });
});

describe("a service's name with its provider", () => {
  it("puts the provider first", () => {
    expect(withProvider("Gmail", "ada@example.com")).toBe(
      "Gmail: ada@example.com",
    );
  });

  it("says a name that is the provider's own once, whatever its case", () => {
    expect(withProvider("Gmail", " gmail ")).toBe(" gmail ");
    expect(withProvider("Anthropic", "Anthropic")).toBe("Anthropic");
  });
});

describe("the words for a service", () => {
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

  it("shows nothing for a time it cannot read (dates.test.ts holds the day's words)", () => {
    expect(dayOf("not a date")).toBe("");
  });

  it("the delete warning names the vault, and says so when no session is live", () => {
    expect(deleteServiceWarning("Engineering", 3)).toBe(
      "Agent sessions on Engineering that have it lose it on the next request. You can restore it from Recently deleted for 30 days.",
    );
    expect(deleteServiceWarning("Engineering", 1)).toBe(
      "Agent sessions on Engineering that have it lose it on the next request. You can restore it from Recently deleted for 30 days.",
    );
    expect(deleteServiceWarning("Engineering", 0)).toBe(
      "No agent session is live on Engineering, so none loses it. You can restore it from Recently deleted for 30 days.",
    );
    // The vault could not be read: still a true sentence, with no number.
    expect(deleteServiceWarning(null, null)).toBe(
      "Agent sessions on its vault that have it lose it on the next request. You can restore it from Recently deleted for 30 days.",
    );
  });

  it("says when a deleted service goes for good, in days, and today once it is due", () => {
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
    expect(destroyServiceWarning("k")).toBe(
      "k is removed for good, with its earlier values and its permissions. It cannot be restored. This cannot be undone.",
    );
  });
});

describe("what a refused service write says", () => {
  // Every write the screens make: the source's own list.
  const WRITES = SERVICE_WRITES;
  const STATUSES = [400, 401, 403, 404, 409, 410, 422, 429, 500, 503];

  it("never shows the API's own sentence, for any write and status", () => {
    for (const write of WRITES) {
      for (const status of STATUSES) {
        const { message } = serviceWriteProblem(refusal(status), write);
        expect(message).not.toContain(API_SENTENCE);
        expect(message).not.toContain("policy rule");
        expect(message.length).toBeGreaterThan(10);
      }
    }
  });

  it("explains a refused restore and destroy, by status", () => {
    expect(serviceWriteProblem(refusal(409), "restore").message).toBe(
      "This vault already has a service with this name. Rename that service, then restore this one.",
    );
    expect(serviceWriteProblem(refusal(403), "restore").message).toBe(
      "Not restored. Either you may not change this vault, or this organization has reached its limit of services.",
    );
    expect(serviceWriteProblem(refusal(409), "destroy").message).toBe(
      "This service was restored, so it was not deleted forever.",
    );
    for (const write of ["restore", "destroy"] as const) {
      expect(serviceWriteProblem(refusal(404), write).message).toBe(
        "This service is no longer in Recently deleted. It was restored or deleted forever.",
      );
    }
    expect(serviceWriteProblem(refusal(403), "destroy").message).toBe(
      "You do not have permission to change this service.",
    );
  });

  it("names the plan for a 403 that is the plan's, and the person otherwise", () => {
    const byPlan = refusal(403, [
      { field: "plan", issue: "plan_required", message: "a-plan" },
    ]);
    expect(serviceWriteProblem(byPlan, "permissions")).toEqual({
      message:
        'Not saved. "Needs approval" is not part of this organization\'s plan.',
      requestId: null,
    });
    expect(serviceWriteProblem(refusal(403), "permissions").message).toBe(
      "You do not have permission to change this service.",
    );
    expect(serviceWriteProblem(refusal(403), "delete").message).toBe(
      "You do not have permission to change this service.",
    );
  });

  const PLAIN = [
    ["rename", "Could not rename the service. Nothing changed. Try again."],
    ["delete", "Could not delete the service. Nothing changed. Try again."],
    // A failed save says the changes are kept.
    ["permissions", "Could not save. Your changes are still here. Try again."],
    ["restore", "Could not restore the service. Nothing changed. Try again."],
    [
      "destroy",
      "Could not delete the service forever. Nothing changed. Try again.",
    ],
    ["plainHttp", "Could not change plain HTTP. Nothing changed. Try again."],
    [
      "replaceValue",
      "Could not replace the value. Nothing changed. Try again.",
    ],
    ["wake", "Could not wake the key. It still rests. Try again."],
  ] as const;

  it("says the gateway could not be reached for a wake that answers 503", () => {
    expect(serviceWriteProblem(refusal(503), "wake")).toEqual({
      message: "Could not confirm the key woke. Check again in a moment.",
      requestId: null,
    });
  });

  it.each(PLAIN)(
    "a %s that fails with no reason says its own plain sentence",
    (write, says) => {
      expect(serviceWriteProblem(refusal(500), write)).toEqual({
        message: says,
        requestId: "req-1",
      });
      expect(serviceWriteProblem(new TypeError("fetch"), write)).toEqual({
        message: says,
        requestId: null,
      });
    },
  );

  it("the table above holds every write", () => {
    expect(PLAIN.map(([write]) => write)).toEqual([...SERVICE_WRITES]);
  });

  it("explains a refused save of permissions, a replaced value and a rename, by status", () => {
    expect(serviceWriteProblem(refusal(422), "permissions").message).toBe(
      "These permissions no longer fit this service. Reload the page and try again.",
    );
    expect(serviceWriteProblem(refusal(422), "replaceValue").message).toBe(
      "This value cannot be used for this key. A key sent in the URL path cannot hold / ? # % or spaces.",
    );
    expect(serviceWriteProblem(refusal(409), "replaceValue").message).toBe(
      "This key changed since you opened it. Reload the page to see the new version, then try again.",
    );
    expect(serviceWriteProblem(refusal(409), "rename").message).toBe(
      "This vault already has a service with this name. Pick another.",
    );
    // Explained: no request id. Not explained: the plain line, with it.
    for (const status of [409, 422])
      for (const write of ["permissions", "replaceValue", "rename"] as const) {
        const problem = serviceWriteProblem(refusal(status), write);
        expect(problem.requestId === null).toBe(
          !problem.message.startsWith("Could not"),
        );
      }
  });

  it("a service that is gone says so, for every write but the three with words of their own", () => {
    for (const write of [
      "rename",
      "delete",
      "permissions",
      "plainHttp",
      "replaceValue",
    ] as const)
      expect(serviceWriteProblem(refusal(404), write)).toEqual({
        message: "This service no longer exists.",
        requestId: null,
      });
  });

  it("gives the request id only for a failure it cannot explain", () => {
    for (const write of WRITES) {
      expect(serviceWriteProblem(refusal(403), write).requestId).toBeNull();
      expect(serviceWriteProblem(refusal(404), write).requestId).toBeNull();
      expect(serviceWriteProblem(refusal(500), write).requestId).toBe("req-1");
      // A dropped connection has no id to give.
      expect(serviceWriteProblem(new TypeError("fetch"), write)).toEqual({
        message: expect.stringMatching(/Try again\.$/),
        requestId: null,
      });
    }
    // A status this write does not explain falls through to the plain line.
    expect(serviceWriteProblem(refusal(409), "delete").requestId).toBe("req-1");
    expect(serviceWriteProblem(refusal(422), "delete").requestId).toBe("req-1");
    expect(serviceWriteProblem(refusal(409), "permissions").requestId).toBe(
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

  it("flags a service last used 90 days ago or more", () => {
    const service = { createdAt: daysAgo(400), lastUsedAt: daysAgo(90) };
    expect(unusedFlag(service, NOW)).toBe("Not used in 90 days");
    expect(unusedFlag({ ...service, lastUsedAt: daysAgo(89) }, NOW)).toBeNull();
  });

  it("never flags a new service that was never used", () => {
    expect(
      unusedFlag({ createdAt: daysAgo(3), lastUsedAt: null }, NOW),
    ).toBeNull();
    expect(
      unusedFlag({ createdAt: daysAgo(30), lastUsedAt: null }, NOW),
    ).toBeNull();
  });

  it("flags a service never used since it was added 90 days ago", () => {
    expect(unusedFlag({ createdAt: daysAgo(120), lastUsedAt: null }, NOW)).toBe(
      "Not used in 90 days",
    );
  });

  it("says Never for a service with no use", () => {
    expect(lastUsedWords(null)).toBe("Never");
    expect(lastUsedWords("not a date")).toBe("");
  });
});

describe("sortedServices", () => {
  const row = (
    id: string,
    kind: Service["kind"],
    name: string,
    app: string | null = null,
  ) => ({ id, kind, name, app });

  it("puts LLM keys first, then apps, then API keys; by app, then name, ignoring case", () => {
    const sorted = sortedServices([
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
      "Claude 1",
      "claude 2",
      "Zed",
      "gitHub",
      "Slack",
      "Mid",
      "Alpha",
      "zebra",
    ]);
  });

  it("keeps two services of one name in one order whatever the page's order, and leaves the page as it was", () => {
    const a = row("a", "api_key", "Key");
    const b = row("b", "api_key", "Key");
    const page = [b, a];
    expect(sortedServices(page)).toEqual([a, b]);
    expect(sortedServices([a, b])).toEqual([a, b]);
    expect(page).toEqual([b, a]);
  });
});

describe("serviceSections", () => {
  const llm = { kind: "llm_key" as const };
  const app = { kind: "app" as const };
  const key = { kind: "api_key" as const };

  it("puts the LLM keys apart from the other services", () => {
    expect(serviceSections([llm, app, key])).toEqual([
      { label: "LLM keys", services: [llm] },
      { label: "Other services", services: [app, key] },
    ]);
  });

  it("leaves out a part with no rows", () => {
    expect(serviceSections([llm])).toEqual([
      { label: "LLM keys", services: [llm] },
    ]);
    expect(serviceSections([app, key])).toEqual([
      { label: "Other services", services: [app, key] },
    ]);
  });
});

describe("the rows for requests outside an app's tools", () => {
  it.each([
    { split: true, listsTools: true, names: ["Other reads", "Other writes"] },
    { split: false, listsTools: true, names: ["Other requests"] },
    { split: false, listsTools: false, names: ["Every request"] },
  ])(
    "are two where the app takes two levels, else one: $names",
    ({ split, listsTools, names }) => {
      expect(otherRowsOf({ split, listsTools }).map((row) => row.name)).toEqual(
        names,
      );
    },
  );
});

describe("the line for what an app was not given", () => {
  it("names the missing permission, and what that means", () => {
    expect(notGrantedWords({ names: ["Manage emails"] })).toEqual({
      title: "Missing permission: Manage emails",
      detail: "Agents can't use it until you add it.",
    });
  });

  it("names several in one line", () => {
    expect(
      notGrantedWords({ names: ["Read emails", "Manage emails"] }),
    ).toEqual({
      title: "Missing permissions: Read emails, Manage emails",
      detail: "Agents can't use them until you add them.",
    });
  });

  // A key's permissions are not ticked when connecting: they are set at
  // the app, and giving the key again reads them anew.
  it("says where to add them, for an app given keys", () => {
    expect(notGrantedWords({ names: ["S3"], setAt: "AWS" })).toEqual({
      title: "Missing permission: S3",
      detail: "Add it in AWS, then refresh.",
    });
    expect(notGrantedWords({ names: ["S3", "Lambda"], setAt: "AWS" })).toEqual({
      title: "Missing permissions: S3, Lambda",
      detail: "Add them in AWS, then refresh.",
    });
  });

  // A PagerDuty key does what its user's role allows: nothing is added to
  // the key itself.
  it("says what to change at the app, for a key that is not given a permission", () => {
    expect(
      notGrantedWords({
        names: ["Make changes"],
        setAt: "PagerDuty",
        change: "Change the role of the key's user",
      }).detail,
    ).toBe("Change the role of the key's user in PagerDuty, then refresh.");
    expect(
      notGrantedWords({ names: ["S3"], setAt: "AWS", change: null }).detail,
    ).toBe("Add it in AWS, then refresh.");
  });

  // Its sign-in asks for nothing: they are set on the app at its provider.
  it("says to add them at the app and reconnect, for a sign-in with nothing to tick", () => {
    expect(
      notGrantedWords({ names: ["Recordings"], setAt: "Zoom", signsIn: true }),
    ).toEqual({
      title: "Missing permission: Recordings",
      detail: "Ask an admin to add it to the app at Zoom, then reconnect.",
    });
    expect(
      notGrantedWords({
        names: ["Read boards", "Write boards"],
        setAt: "monday.com",
        signsIn: true,
      }).detail,
    ).toBe(
      "Ask an admin to add them to the app at monday.com, then reconnect.",
    );
    // "GitHub App" is the app's name here, and GitHub is where it is set.
    expect(
      notGrantedWords({
        names: ["Contents"],
        setAt: "GitHub App",
        signsIn: true,
      }).detail,
    ).toBe("Ask an admin to add it to the app at GitHub, then reconnect.");
    // With no name to say where, the sign-in's own words stand.
    expect(
      notGrantedWords({ names: ["Recordings"], signsIn: true }).detail,
    ).toBe("Agents can't use it until you add it.");
  });

  // The rest are in the note when it is opened.
  it("names three at most, and marks that there are more on the last of them", () => {
    expect(
      notGrantedWords({ names: ["EC2", "CloudWatch Logs", "DynamoDB"] }).title,
    ).toBe("Missing permissions: EC2, CloudWatch Logs, DynamoDB");
    expect(
      notGrantedWords({
        names: ["EC2", "CloudWatch Logs", "DynamoDB", "SES", "IAM"],
        setAt: "AWS",
      }),
    ).toEqual({
      title: "Missing permissions: EC2, CloudWatch Logs, DynamoDB…",
      detail: "Add them in AWS, then refresh.",
    });
  });
});

describe("a connection that was given none of its permissions", () => {
  it("is not said to be allowed, whatever its levels", () => {
    const none = aSummary({ service: "allow", ungranted: ["read", "write"] });
    expect(summaryWords(none)).toEqual({
      tone: "unset",
      text: "Missing permissions",
    });
    expect(briefSummaryWords(none)).toEqual({
      tone: "unset",
      text: "Missing permissions",
    });
    // Given something: its levels speak again.
    expect(summaryWords(aSummary({ service: "allow" })).text).toBe(
      "Always allowed",
    );
  });
});
