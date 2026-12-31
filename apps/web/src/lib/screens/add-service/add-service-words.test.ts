import { describe, expect, it } from "vitest";
import { createServiceBodySchema } from "@onecli/api/lib/openapi/services";
import { V2ApiError } from "@/lib/api/v2-client";
import { keyValueOf, type KeySource } from "@/lib/api/v2-sources";
import type { App } from "@/lib/api/v2-apps";
import {
  APPS_PER_PAGE,
  LLM_PROVIDERS,
  addServiceProblem,
  apiKeyBody,
  apiKeyProblems,
  appsPage,
  leadingFirst,
  LEADING_APPS,
  LLM_PROVIDER_TILES,
  connectProblem,
  type ConnectStop,
  headerProblem,
  hostProblem,
  isLlmProvider,
  llmKeyBody,
  matchingApps,
  nameProblem,
  pathProblem,
  valueProblem,
  type ApiKeyFields,
  EMPTY_API_KEY,
  paramProblem,
  pathTemplateProblem,
} from "./add-service-words";

const FIELDS: ApiKeyFields = {
  ...EMPTY_API_KEY,
  name: "Stripe test key",
  value: "sk_test_planted",
  host: "api.stripe.com",
};

const app = (n: number, over: Partial<App> = {}): App => ({
  id: `app-${n}`,
  name: `App ${String(n).padStart(2, "0")}`,
  description: "An app.",
  icon: "/icons/app.svg",
  darkIcon: null,
  connection: "oauth",
  database: false,
  setup: "ready",
  available: true,
  ...over,
});
const APPS = Array.from({ length: 30 }, (_, n) => app(n + 1));

describe("a key's fields", () => {
  it("needs a name of 1 to 255 characters after trimming", () => {
    expect(nameProblem("")).toBe("Give the key a name.");
    expect(nameProblem("   ")).toBe("Give the key a name.");
    expect(nameProblem("a")).toBeNull();
    expect(nameProblem("a".repeat(255))).toBeNull();
    expect(nameProblem(` ${"a".repeat(255)} `)).toBeNull();
    expect(nameProblem("a".repeat(256))).toBe(
      "Use 255 characters or fewer for the name.",
    );
  });

  it("needs a key of 1 to 10000 characters", () => {
    expect(valueProblem("")).toMatch(/Paste/);
    expect(valueProblem(" \n")).toMatch(/Paste/);
    expect(valueProblem("k")).toBeNull();
    expect(valueProblem("k".repeat(10000))).toBeNull();
    expect(valueProblem("k".repeat(10001))).toMatch(/10000/);
  });

  it("takes a host alone: no scheme, no path, no spaces", () => {
    expect(hostProblem("")).toBe("Say which host the key is for.");
    expect(hostProblem("api.stripe.com")).toBeNull();
    expect(hostProblem("  api.stripe.com  ")).toBeNull();
    expect(hostProblem("*.example.com")).toBeNull();
    expect(hostProblem("https://api.stripe.com")).toMatch(/without https/);
    expect(hostProblem("api.stripe.com/v1")).toMatch(/path field/);
    expect(hostProblem("api stripe.com")).toMatch(/no spaces/);
    expect(hostProblem("a".repeat(1001))).toBe(
      "Use 1000 characters or fewer for the host.",
    );
  });

  // A key is added to every host its pattern matches: a wildcard that
  // covers a whole public suffix would send it to strangers.
  it("refuses a wildcard the API refuses", () => {
    expect(hostProblem("*")).toMatch(/not allowed/);
    expect(hostProblem("*.com")).toMatch(/not allowed/);
  });

  it("takes a header name that is one HTTP token", () => {
    expect(headerProblem("")).toBe("Name the header the key is sent in.");
    expect(headerProblem("Authorization")).toBeNull();
    expect(headerProblem("X-Api-Key")).toBeNull();
    expect(headerProblem("X Api Key")).toMatch(/no spaces/);
    expect(headerProblem("X-Key:")).toMatch(/letters/);
    expect(headerProblem("X-Key\r\nX-Other")).toMatch(/letters/);
  });

  it("takes a path that starts with /, or none at all", () => {
    expect(pathProblem("")).toBeNull();
    expect(pathProblem("/v1/*")).toBeNull();
    expect(pathProblem("v1/*")).toMatch(/starts with/);
    expect(pathProblem("/v1 /x")).toMatch(/no spaces/);
    expect(pathProblem(`/${"a".repeat(1000)}`)).toMatch(/1000/);
  });
});

describe("an API key's body", () => {
  it("finds nothing wrong with a filled form, and names each field that is", () => {
    expect(apiKeyProblems(FIELDS)).toEqual({});
    expect(
      Object.keys(
        apiKeyProblems({
          ...EMPTY_API_KEY,
          sentAs: "header",
          path: "v1",
        }),
      ).sort(),
    ).toEqual(["header", "host", "name", "path", "value"]);
    // Only the chosen way's own field is checked.
    expect(Object.keys(apiKeyProblems({ ...FIELDS, sentAs: "param" }))).toEqual(
      ["param"],
    );
    expect(Object.keys(apiKeyProblems({ ...FIELDS, sentAs: "path" }))).toEqual([
      "pathTemplate",
    ]);
  });

  it("takes a parameter name without spaces, =, & or #", () => {
    expect(paramProblem("key")).toBeNull();
    expect(paramProblem("")).toMatch(/Name the URL parameter/);
    expect(paramProblem("a=b")).toMatch(/no spaces/);
  });

  it("takes a path template with {value} once", () => {
    expect(pathTemplateProblem("/bot{value}")).toBeNull();
    expect(pathTemplateProblem("")).toMatch(/where the key goes/);
    expect(pathTemplateProblem("bot{value}")).toMatch(/starts with/);
    expect(pathTemplateProblem("/bot")).toMatch(/once/);
    expect(pathTemplateProblem("/{value}/{value}")).toMatch(/once/);
  });

  it("is a body the API's schema takes, for each of the four ways", () => {
    const bearer = apiKeyBody(FIELDS);
    expect(bearer).toEqual({
      kind: "api_key",
      name: "Stripe test key",
      value: "sk_test_planted",
      hostPattern: "api.stripe.com",
      injectionConfig: {
        headerName: "Authorization",
        valueFormat: "Bearer {value}",
      },
    });
    const header = apiKeyBody({
      ...FIELDS,
      sentAs: "header",
      header: " X-Api-Key ",
    });
    expect(header).toMatchObject({
      injectionConfig: { headerName: "X-Api-Key" },
    });
    const param = apiKeyBody({ ...FIELDS, sentAs: "param", param: "key" });
    expect(param).toMatchObject({ injectionConfig: { paramName: "key" } });
    const path = apiKeyBody({
      ...FIELDS,
      sentAs: "path",
      pathTemplate: "/bot{value}",
      path: "/ignored",
    });
    expect(path).toMatchObject({
      injectionConfig: { pathTemplate: "/bot{value}" },
    });
    expect(path).not.toHaveProperty("pathPattern");
    for (const body of [bearer, header, param, path])
      expect(createServiceBodySchema.safeParse(body).success).toBe(true);
  });

  it("trims what was typed, and leaves out an empty path", () => {
    const body = apiKeyBody({
      ...FIELDS,
      name: "  Key  ",
      value: "  sk_test_planted\n",
      host: " api.stripe.com ",
      path: "  ",
    });
    expect(body).toEqual({
      kind: "api_key",
      name: "Key",
      value: "sk_test_planted",
      hostPattern: "api.stripe.com",
      injectionConfig: {
        headerName: "Authorization",
        valueFormat: "Bearer {value}",
      },
    });
  });

  it("sends the picked source and no value, and checks no pasted value", () => {
    const source: KeySource = {
      provider: "onepassword",
      ref: "op://v1/i1/f1",
      label: ["Engineering", "Stripe", "credential"],
    };
    const fields = { ...FIELDS, value: "" };
    expect(apiKeyProblems(fields)).toHaveProperty("value");
    expect(apiKeyProblems(fields, true)).toEqual({});
    const body = apiKeyBody({ ...FIELDS, value: "typed then picked" }, source);
    expect(body).toMatchObject({ source });
    expect(body).not.toHaveProperty("value");
    expect(createServiceBodySchema.safeParse(body).success).toBe(true);
  });

  it("sends a path when one was given", () => {
    const body = apiKeyBody({ ...FIELDS, path: " /v1/* " });
    expect(body).toMatchObject({ pathPattern: "/v1/*" });
    expect(createServiceBodySchema.safeParse(body).success).toBe(true);
  });
});

describe("an LLM key's body", () => {
  it("offers the two providers the API takes", () => {
    expect(LLM_PROVIDERS.map((provider) => provider.id)).toEqual([
      "anthropic",
      "openai",
    ]);
    expect(isLlmProvider("openai")).toBe(true);
    expect(isLlmProvider("gemini")).toBe(false);
    expect(isLlmProvider("")).toBe(false);
  });

  it("is a body the API's schema takes, with no name, host or header", () => {
    const body = llmKeyBody({
      provider: "anthropic",
      value: keyValueOf(" sk-ant-planted\n", null),
    });
    const sourced = llmKeyBody({
      provider: "openai",
      value: keyValueOf("", {
        provider: "bitwarden",
        ref: "bw://0f8c2a1e-6b1d-4a6e-9f3c-1d2e3f4a5b6c",
      }),
    });
    expect(sourced).toEqual({
      kind: "llm_key",
      source: {
        provider: "bitwarden",
        ref: "bw://0f8c2a1e-6b1d-4a6e-9f3c-1d2e3f4a5b6c",
      },
      provider: "openai",
    });
    expect(createServiceBodySchema.safeParse(sourced).success).toBe(true);
    // The API names it by its kind: "Anthropic API key", or "... 2" when
    // that is taken.
    expect(body).toEqual({
      kind: "llm_key",
      value: "sk-ant-planted",
      provider: "anthropic",
    });
    expect(createServiceBodySchema.safeParse(body).success).toBe(true);
  });
});

describe("a refused add", () => {
  const API_SENTENCE = "The vault already holds a service with this name.";
  const refusal = (status: number) =>
    new V2ApiError({
      status,
      code: null,
      message: API_SENTENCE,
      details: [],
      requestId: "req-7",
    });

  it("has its own sentence for each known status, and no request id", () => {
    const seen = new Set<string>();
    for (const status of [400, 403, 404, 409, 429]) {
      const problem = addServiceProblem(refusal(status));
      expect(problem.requestId).toBeNull();
      expect(problem.message).not.toBe("");
      seen.add(problem.message);
    }
    expect(seen.size).toBe(5);
    expect(addServiceProblem(refusal(422)).message).toBe(
      addServiceProblem(refusal(400)).message,
    );
    expect(addServiceProblem(refusal(403)).message).toMatch(/permission/);
    expect(addServiceProblem(refusal(404)).message).toMatch(/no longer exists/);
    expect(addServiceProblem(refusal(409)).message).toMatch(/this name/);
  });

  it("never shows the API's own sentence, except a provider's refusal of the key", () => {
    for (const status of [400, 403, 404, 409, 422, 429, 500, 502])
      expect(addServiceProblem(refusal(status)).message).not.toContain(
        API_SENTENCE,
      );
  });

  it("shows the API's sentence when a provider refused the key", () => {
    const PROVIDER_SENTENCE = "Anthropic did not accept this key.";
    const refused = (status: number, details: V2ApiError["details"]) =>
      new V2ApiError({
        status,
        code: null,
        message: PROVIDER_SENTENCE,
        details,
        requestId: "req-7",
      });
    for (const status of [400, 422])
      expect(
        addServiceProblem(
          refused(status, [{ field: "value", issue: "refused", message: "m" }]),
        ),
      ).toEqual({ message: PROVIDER_SENTENCE, requestId: null });
    // Any other detail, or the same detail on another status, keeps the
    // dashboard's own words.
    for (const details of [
      [{ field: "value", issue: "too_long", message: "m" }],
      [{ field: "hostPattern", issue: "refused", message: "m" }],
    ])
      expect(addServiceProblem(refused(400, details)).message).toBe(
        addServiceProblem(refusal(400)).message,
      );
    expect(
      addServiceProblem(
        refused(409, [{ field: "value", issue: "refused", message: "m" }]),
      ).message,
    ).toBe(addServiceProblem(refusal(409)).message);
  });

  it("gives the request id only for a failure it cannot explain", () => {
    expect(addServiceProblem(refusal(500))).toEqual({
      message: "Could not add the service. Nothing changed. Try again.",
      requestId: "req-7",
    });
    expect(addServiceProblem(new Error("network"))).toEqual({
      message: "Could not add the service. Nothing changed. Try again.",
      requestId: null,
    });
  });
});

describe("the apps grid", () => {
  it("shows fifteen apps a page, the leading ones first", () => {
    expect(APPS_PER_PAGE).toBe(15);
    const first = appsPage(APPS, "", 1);
    // The fixtures hold none of the leading apps, so they keep their order.
    expect(first.apps.map((a) => a.id)).toEqual(
      APPS.slice(0, 15).map((a) => a.id),
    );
    expect(first).toMatchObject({ page: 1, pages: 2, total: 30 });
    const last = appsPage(APPS, "", 2);
    expect(last.apps).toHaveLength(15);
  });

  it("leads with a developer's tools, in our order, before mail and calendars", () => {
    const apps = [
      app(1, { id: "affinity", name: "Affinity" }),
      app(2, { id: "gmail", name: "Gmail" }),
      app(3, { id: "aws", name: "AWS" }),
      app(4, { id: "notion", name: "Notion" }),
      app(5, { id: "github", name: "GitHub" }),
    ];
    expect(leadingFirst(apps).map((a) => a.id)).toEqual([
      "github",
      "aws",
      "notion",
      "gmail",
      "affinity",
    ]);
    expect(appsPage(apps, "", 1).apps[0]?.id).toBe("github");
    // A search lists by name: the person is reading names.
    expect(appsPage(apps, "a", 1).apps.map((a) => a.id)).toEqual([
      "affinity",
      "aws",
      "gmail",
    ]);
  });

  it("lists a search by name, the providers' tiles among the apps", () => {
    const apps = [
      ...LLM_PROVIDER_TILES,
      app(1, { id: "cloudflare", name: "Cloudflare" }),
      app(2, { id: "notion", name: "Notion" }),
    ];
    // With nothing typed the providers lead. A search finds them in their
    // place among the names.
    expect(appsPage(apps, "", 1).apps.map((a) => a.name)).toEqual([
      "Anthropic",
      "OpenAI",
      "Notion",
      "Cloudflare",
    ]);
    expect(appsPage(apps, "o", 1).apps.map((a) => a.name)).toEqual([
      "Anthropic",
      "Cloudflare",
      "Notion",
      "OpenAI",
    ]);
  });

  it("leads with the LLM providers, then a developer's tools, and names none twice", () => {
    // The providers are tiles of the All tab alone.
    expect(LEADING_APPS.slice(0, 2)).toEqual(["anthropic", "openai"]);
    expect(LLM_PROVIDER_TILES.map((tile) => tile.id)).toEqual([
      "anthropic",
      "openai",
    ]);
    expect(LLM_PROVIDER_TILES.every((tile) => isLlmProvider(tile.id))).toBe(
      true,
    );
    expect(LEADING_APPS.slice(2, 16)).toEqual([
      "github",
      "linear",
      "aws",
      "notion",
      "supabase",
      "vercel",
      "cloudflare",
      "sentry",
      "attio",
      "flyio",
      "fathom",
      "fireflies",
      "granola",
      "posthog",
    ]);
    // No Google or Microsoft app on the first page, with the providers
    // on it (All) or without them (App).
    expect(
      LEADING_APPS.slice(0, APPS_PER_PAGE + 2).filter((id) =>
        /^(gmail|google-|outlook-|microsoft-)/.test(id),
      ),
    ).toEqual([]);
    expect(new Set(LEADING_APPS).size).toBe(LEADING_APPS.length);
  });

  it("finds by name, whatever the case, and not by description or id", () => {
    const apps = [
      app(1, { name: "GitHub", description: "Code hosting" }),
      app(2, { name: "GitLab", description: "Like github" }),
      app(3, { id: "github-app", name: "Octo" }),
    ];
    expect(matchingApps(apps, "  gitH ").map((a) => a.name)).toEqual([
      "GitHub",
    ]);
    expect(matchingApps(apps, "git").map((a) => a.name)).toEqual([
      "GitHub",
      "GitLab",
    ]);
    expect(matchingApps(apps, "")).toHaveLength(3);
    expect(appsPage(apps, "zzz", 1)).toEqual({
      apps: [],
      page: 1,
      pages: 1,
      total: 0,
    });
  });

  it("a page that is not there is the nearest one that is", () => {
    expect(appsPage(APPS, "", 9).page).toBe(2);
    expect(appsPage(APPS, "", 0).page).toBe(1);
    expect(appsPage(APPS, "", -4).page).toBe(1);
    expect(appsPage(APPS, "", Number.NaN).page).toBe(1);
    expect(appsPage(APPS, "", 2.9).page).toBe(2);
    expect(appsPage(APPS.slice(0, 15), "", 1).pages).toBe(1);
    expect(appsPage(APPS.slice(0, 16), "", 1).pages).toBe(2);
  });
});

describe("connectProblem", () => {
  const STOPS: ConnectStop[] = [
    "blocked",
    "closed",
    "failed",
    "existing",
    "needs_setup",
    "elsewhere",
  ];

  it("has its own sentence for each way a connect stops, but a window the person closed", () => {
    const said = STOPS.map((stop) => connectProblem(stop, "Slack", "Ops"));
    expect(new Set(said).size).toBe(STOPS.length);
    for (const [i, sentence] of said.entries()) {
      if (STOPS[i] === "closed") expect(sentence).toBeNull();
      else expect(sentence).toMatch(/\.$/);
    }
    // No button comes with the words any more, so none of them points at one.
    for (const sentence of said)
      expect(sentence ?? "").not.toMatch(/Try again/);
  });

  it("names the app, and the vault when nothing reached it", () => {
    expect(connectProblem("needs_setup", "Slack", "Ops")).toContain("Slack");
    expect(connectProblem("failed", "Slack", "Ops")).toContain("Ops");
    expect(connectProblem("existing", "Slack", "Ops")).toContain("Ops");
    expect(connectProblem("elsewhere", "Slack", "Ops")).toContain("Ops");
  });
});
