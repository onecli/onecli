import { afterEach, describe, expect, it, vi } from "vitest";
import { contextDev } from "./context-dev";
import { contextDevPermissions } from "./app-permissions/context-dev";
import { catalogToolsFor } from "../testing/catalog-tools";

const resolveMetadata =
  contextDev.connectionMethod.type === "api_key"
    ? contextDev.connectionMethod.resolveMetadata
    : undefined;

if (!resolveMetadata)
  throw new Error("context-dev must expose resolveMetadata");

const response = (status: number) => ({ status });

describe("context-dev resolveMetadata", () => {
  afterEach(() => vi.unstubAllGlobals());

  // GET /org/usage reads the credit balance and spends none. Bounded: the
  // connect request awaits it.
  it("probes /org/usage with the trimmed key as a Bearer, bounded", async () => {
    const fetchMock = vi.fn().mockResolvedValue(response(200));
    vi.stubGlobal("fetch", fetchMock);
    await resolveMetadata({ apiKey: " ctxt_secret_key \n" });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.context.dev/v1/org/usage",
      {
        headers: { Authorization: "Bearer ctxt_secret_key" },
        signal: expect.any(AbortSignal),
      },
    );
  });

  it("hard-fails on 401: a missing, mistyped, or revoked key", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(401)));
    await expect(resolveMetadata({ apiKey: "bad" })).rejects.toThrow(
      /Context\.dev rejected this API key/,
    );
  });

  // 403 is a restricted key without the usage permission: still a real key.
  it.each([200, 403, 429, 500])(
    "accepts the key on %s (no identity to label it with)",
    async (status) => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(status)));
      await expect(resolveMetadata({ apiKey: "k" })).resolves.toBeNull();
    },
  );

  it("never hard-fails when Context.dev is unreachable", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    await expect(resolveMetadata({ apiKey: "k" })).resolves.toBeNull();
  });
});

const toolsFor = catalogToolsFor(contextDevPermissions);

describe("context-dev permission catalog", () => {
  const API = "api.context.dev";

  // Every operation in Context.dev's published OpenAPI, one row each, except
  // the two monitor reads pinned below.
  it.each([
    ["POST", "/v1/search", ["search"]],
    ["POST", "/v1/news/search", ["news_search"]],
    ["POST", "/v1/scholar/search", ["scholar_search"]],
    ["POST", "/v1/web/scrape", ["scrape"]],
    ["POST", "/v1/web/crawl", ["crawl"]],
    ["GET", "/v1/web/urls?domain=example.com", ["map"]],
    ["POST", "/v1/web/answers", ["answers"]],
    ["POST", "/v1/parse", ["parse"]],
    ["POST", "/v1/brand", ["brand"]],
    ["GET", "/v1/brand/search?query=lin", ["brand_search"]],
    ["POST", "/v1/utility/prefetch", ["prefetch"]],
    ["GET", "/v1/web/naics?input=linear.app", ["classify"]],
    ["GET", "/v1/web/sic?input=linear.app", ["classify"]],
    ["POST", "/v1/company/search", ["company_search"]],
    ["POST", "/v1/people/search", ["people_search"]],
    ["POST", "/v1/people/enrich", ["people_enrich"]],
    ["GET", "/v1/org/usage", ["usage"]],
    ["GET", "/v1/org/usage/history", ["usage"]],
    ["GET", "/v1/org/logs", ["logs"]],
    ["GET", "/v1/org/logs/req_1", ["logs"]],
    ["GET", "/v1/org/browser/profiles", ["browser_profiles"]],
    ["GET", "/v1/batch/list", ["view_batches"]],
    ["GET", "/v1/batch/b1", ["view_batches"]],
    ["GET", "/v1/batch/b1/results", ["view_batches"]],
    ["GET", "/v1/monitors/runs", ["monitor_activity"]],
    ["GET", "/v1/monitors/changes", ["monitor_activity"]],
    ["GET", "/v1/monitors/changes/c1", ["monitor_activity"]],
    ["GET", "/v1/monitors/limits", ["monitor_activity"]],
    ["GET", "/v1/monitors/credit-usage", ["monitor_activity"]],
    ["GET", "/v1/monitors/m1/runs", ["monitor_activity"]],
    ["GET", "/v1/monitors/m1/runs/r1", ["monitor_activity"]],
    ["GET", "/v1/monitors/m1/changes", ["monitor_activity"]],
    ["POST", "/v1/webhooks/deliveries", ["list_webhook_deliveries"]],
    ["GET", "/v1/webhooks/deliveries/d1", ["get_webhook_delivery"]],
    ["GET", "/v1/webhooks/deliveries/d1/attempts", ["get_webhook_delivery"]],
    ["GET", "/v1/access-policies", ["view_access_policies"]],
    ["GET", "/v1/access-policies/p1", ["view_access_policies"]],
    ["POST", "/v1/feedback", ["feedback"]],
    ["POST", "/v1/batch/submit", ["submit_batch"]],
    ["POST", "/v1/batch/b1/cancel", ["cancel_batch"]],
    ["DELETE", "/v1/batch/b1", ["delete_batch"]],
    ["DELETE", "/v1/batch/storage", ["delete_batch"]],
    ["PUT", "/v1/batch/storage", ["set_batch_storage"]],
    ["POST", "/v1/monitors", ["create_monitor"]],
    ["PATCH", "/v1/monitors/m1", ["update_monitor"]],
    ["DELETE", "/v1/monitors/m1", ["update_monitor"]],
    ["POST", "/v1/monitors/m1/run", ["run_monitor"]],
    [
      "POST",
      "/v1/monitors/m1/webhook/rotate-secret",
      ["rotate_monitor_secret"],
    ],
    ["POST", "/v1/webhooks/deliveries/d1/retry", ["retry_webhook_delivery"]],
    ["POST", "/v1/access-policies", ["create_access_policy"]],
    ["PATCH", "/v1/access-policies/p1", ["update_access_policy"]],
    ["DELETE", "/v1/access-policies/p1", ["update_access_policy"]],
  ])("%s %s → %j", (method, path, expected) => {
    expect(toolsFor(method, API, path)).toEqual(expected);
  });

  // Both return the webhook signing secret to a full-access key, so the
  // service's own level decides them, never a read tool.
  it("leaves the monitor list and a monitor's settings to the service level", () => {
    expect(toolsFor("GET", API, "/v1/monitors")).toEqual([]);
    expect(toolsFor("GET", API, "/v1/monitors/m1")).toEqual([]);
    expect(contextDevPermissions.unlistedReads).toBeUndefined();
  });

  // The page's own path and query follow the reader's host, so any depth is
  // the same read.
  it.each([
    ["GET", "r.context.dev", "/https://example.com/a/b?c=d", ["read_url"]],
    ["POST", "r.context.dev", "/", ["read_url"]],
    ["GET", "s.context.dev", "/best+vector+databases", ["search_url"]],
    ["GET", "s.context.dev", "/?q=vector+databases", ["search_url"]],
    ["POST", "s.context.dev", "/", ["search_url"]],
    ["DELETE", "r.context.dev", "/https://example.com", []],
  ])("%s %s%s → %j", (method, host, path, expected) => {
    expect(toolsFor(method, host, path)).toEqual(expected);
  });

  it.each([
    ["POST", "/mcp"],
    ["POST", "/mcp/"],
    ["GET", "/mcp"],
    ["DELETE", "/mcp/"],
  ])("%s mcp.context.dev%s → mcp_access", (method, path) => {
    expect(toolsFor(method, "mcp.context.dev", path)).toEqual(["mcp_access"]);
  });

  it("covers nothing outside the documented API and the MCP server", () => {
    expect(toolsFor("GET", API, "/v1/search")).toEqual([]);
    expect(toolsFor("POST", API, "/search")).toEqual([]);
    expect(toolsFor("GET", API, "/v1/batch/b1/results/extra")).toEqual([]);
    expect(toolsFor("GET", API, "/v1/monitors/m1/webhook")).toEqual([]);
    expect(toolsFor("POST", API, "/mcp")).toEqual([]);
    expect(toolsFor("POST", "mcp.context.dev", "/v1/search")).toEqual([]);
    for (const path of ["/mcpx", "/token", "/authorize", "/register"]) {
      expect(toolsFor("POST", "mcp.context.dev", path), path).toEqual([]);
    }
  });

  // The MCP server can run the API's writes, so it is not a read.
  it("keeps the MCP server and every change out of the reads", () => {
    const reads = contextDevPermissions.groups
      .filter((g) => g.category === "read")
      .flatMap((g) => g.tools.map((t) => t.id));
    for (const id of [
      "mcp_access",
      "feedback",
      "submit_batch",
      "create_monitor",
      "rotate_monitor_secret",
      "create_access_policy",
    ]) {
      expect(reads, id).not.toContain(id);
    }
  });
});
