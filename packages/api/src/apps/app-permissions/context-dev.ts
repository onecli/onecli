import {
  toolFactory,
  type AppPermissionDefinition,
  type AppTool,
} from "./types";

// Context.dev REST API (api.context.dev/v1), every operation in its published
// OpenAPI (docs.context.dev/openapi.json), plus three hosts of their own: the
// reader and search shortcuts (docs.context.dev/url-shortcuts) and the MCP
// server. All of them take the same Bearer API key.
//
// Two GETs are left to the service's own level on purpose: GET /monitors and
// GET /monitors/{monitor_id} return a monitor's webhook signing secret to a
// full-access key, so no read tool covers them and "Other reads" stays held
// (see `catalog-unlisted-reads.test.ts`).
//
// POST /webhooks/deliveries carries its filters in the body and is a read.
// Search, scrape, crawl, and the data lookups are POST reads that spend
// credits. Batches and monitors create work that keeps running, so starting,
// changing, and deleting them are writes.
//
// A scrape can also run browser steps and sign in to a site, but only its
// body says so (`sharedParams.actions` and `.profile`), and tools match on
// method, host, and path. It stays one read whose description says both.
const tool = toolFactory("api.context.dev");

const read: AppTool[] = [
  tool(
    "search",
    "Search",
    "Search the web and get ranked results for a query",
    "/v1/search",
    ["POST"],
  ),
  tool(
    "news_search",
    "Search news",
    "Search recent news articles",
    "/v1/news/search",
    ["POST"],
  ),
  tool(
    "scholar_search",
    "Search Scholar",
    "Search academic papers",
    "/v1/scholar/search",
    ["POST"],
  ),
  tool(
    "scrape",
    "Scrape",
    "Read a web page. Can also click, type, and sign in on it",
    "/v1/web/scrape",
    ["POST"],
  ),
  // Both shortcut hosts serve nothing else: the whole path is the page to
  // read, or the words to search for. A POST carries the same in its body.
  {
    id: "read_url",
    name: "Read a page by URL",
    description: "Read a web page as text through r.context.dev",
    hostPattern: "r.context.dev",
    pathPattern: "/*",
    methods: ["GET", "POST"],
  },
  {
    id: "search_url",
    name: "Search by URL",
    description: "Search the web through s.context.dev",
    hostPattern: "s.context.dev",
    pathPattern: "/*",
    methods: ["GET", "POST"],
  },
  tool(
    "crawl",
    "Crawl",
    "Crawl a website from a starting URL and read its pages",
    "/v1/web/crawl",
    ["POST"],
  ),
  tool("map", "Map URLs", "List the URLs on a website", "/v1/web/urls", [
    "GET",
  ]),
  tool(
    "answers",
    "Answer a research task",
    "Research a question on the web and get a cited answer",
    "/v1/web/answers",
    ["POST"],
  ),
  tool(
    "parse",
    "Parse a file",
    "Convert a document such as a PDF into text",
    "/v1/parse",
    ["POST"],
  ),
  tool(
    "brand",
    "Get a brand",
    "Look up a company's brand: logos, colors, fonts, and description",
    "/v1/brand",
    ["POST"],
  ),
  tool(
    "brand_search",
    "Search brands",
    "Auto-complete brands by name",
    "/v1/brand/search",
    ["GET"],
  ),
  tool(
    "prefetch",
    "Prefetch brand data",
    "Warm up a brand lookup so the next request is fast",
    "/v1/utility/prefetch",
    ["POST"],
  ),
  tool(
    "classify",
    "Classify industry codes",
    "Get a company's NAICS or SIC industry codes",
    "/v1/web/naics",
    ["GET"],
    ["/v1/web/sic"],
  ),
  tool(
    "company_search",
    "Search companies",
    "Find companies by filters such as industry, size, and location",
    "/v1/company/search",
    ["POST"],
  ),
  tool(
    "people_search",
    "Search people",
    "Find people by filters such as role, company, and location",
    "/v1/people/search",
    ["POST"],
  ),
  tool(
    "people_enrich",
    "Enrich a person",
    "Look up a person's professional profile",
    "/v1/people/enrich",
    ["POST"],
  ),
  tool(
    "usage",
    "View usage",
    "Read the credit balance, plan limits, and usage history",
    "/v1/org/usage",
    ["GET"],
    ["/v1/org/usage/history"],
  ),
  // The list, and one request log (one segment exactly: the request_id).
  tool(
    "logs",
    "Read request logs",
    "Read the account's API request logs",
    "/v1/org/logs",
    ["GET"],
    ["/v1/org/logs/*/"],
  ),
  tool(
    "browser_profiles",
    "List browser profiles",
    "List the saved sign-ins the account can scrape with",
    "/v1/org/browser/profiles",
    ["GET"],
  ),
  // One segment exactly: /batch/list or a batch_id. Results are one deeper.
  tool(
    "view_batches",
    "View batches",
    "List batches, check a batch's progress, and read its results",
    "/v1/batch/*/",
    ["GET"],
    ["/v1/batch/*/results"],
  ),
  // Runs, changes, limits, and credit usage. Not GET /monitors or
  // GET /monitors/{monitor_id}: those return the webhook signing secret.
  tool(
    "monitor_activity",
    "View monitor runs and changes",
    "Read monitor runs, detected changes, limits, and credit usage",
    "/v1/monitors/runs",
    ["GET"],
    [
      "/v1/monitors/changes",
      "/v1/monitors/changes/*/",
      "/v1/monitors/limits",
      "/v1/monitors/credit-usage",
      "/v1/monitors/*/runs",
      "/v1/monitors/*/runs/*/",
      "/v1/monitors/*/changes",
    ],
  ),
  tool(
    "list_webhook_deliveries",
    "Search webhook deliveries",
    "Search the webhook deliveries of batches and monitors",
    "/v1/webhooks/deliveries",
    ["POST"],
  ),
  tool(
    "get_webhook_delivery",
    "View a webhook delivery",
    "Read one webhook delivery and its attempts",
    "/v1/webhooks/deliveries/*/",
    ["GET"],
    ["/v1/webhooks/deliveries/*/attempts"],
  ),
  tool(
    "view_access_policies",
    "View access policies",
    "Read the rules that limit which websites a key can reach",
    "/v1/access-policies",
    ["GET"],
    ["/v1/access-policies/*/"],
  ),
];

const write: AppTool[] = [
  tool(
    "feedback",
    "Submit feedback",
    "Tell Context.dev how useful a result was",
    "/v1/feedback",
    ["POST"],
  ),
  tool(
    "submit_batch",
    "Submit a batch",
    "Start a batch that scrapes or crawls many URLs",
    "/v1/batch/submit",
    ["POST"],
  ),
  tool(
    "cancel_batch",
    "Cancel a batch",
    "Stop a running batch",
    "/v1/batch/*/cancel",
    ["POST"],
  ),
  // One segment exactly: a batch_id, or `storage` (the default S3
  // destination, which DELETE clears).
  tool(
    "delete_batch",
    "Delete a batch",
    "Delete a batch and its results, or clear the default S3 destination",
    "/v1/batch/*/",
    ["DELETE"],
  ),
  tool(
    "set_batch_storage",
    "Set batch storage",
    "Set the S3 bucket batch results are written to by default",
    "/v1/batch/storage",
    ["PUT"],
  ),
  tool(
    "create_monitor",
    "Create a monitor",
    "Start watching a page or a search for changes",
    "/v1/monitors",
    ["POST"],
  ),
  tool(
    "update_monitor",
    "Update or delete a monitor",
    "Change, pause, or delete a monitor",
    "/v1/monitors/*/",
    ["PATCH", "DELETE"],
  ),
  tool(
    "run_monitor",
    "Run a monitor now",
    "Run a monitor outside its schedule",
    "/v1/monitors/*/run",
    ["POST"],
  ),
  tool(
    "rotate_monitor_secret",
    "Rotate a monitor webhook secret",
    "Replace the secret that signs a monitor's webhook deliveries",
    "/v1/monitors/*/webhook/rotate-secret",
    ["POST"],
  ),
  tool(
    "retry_webhook_delivery",
    "Retry a webhook delivery",
    "Send a webhook delivery again",
    "/v1/webhooks/deliveries/*/retry",
    ["POST"],
  ),
  tool(
    "create_access_policy",
    "Create an access policy",
    "Add a rule that limits which websites a key can reach",
    "/v1/access-policies",
    ["POST"],
  ),
  tool(
    "update_access_policy",
    "Update or delete an access policy",
    "Change or remove a rule that limits which websites a key can reach",
    "/v1/access-policies/*/",
    ["PATCH", "DELETE"],
  ),
  // The MCP server exposes the API's tools, writes included (its scopes are
  // api.read, api.feedback, and api.write), so it sits with the writes. Only
  // /mcp, the documented URL, with or without a trailing slash: the same host
  // serves Context.dev's OAuth endpoints, which agents never call.
  {
    id: "mcp_access",
    name: "MCP server",
    description:
      "Use every Context.dev tool through the hosted Context.dev MCP server",
    hostPattern: "mcp.context.dev",
    pathPattern: "/mcp",
    aliasPatterns: ["/mcp/*"],
  },
];

export const contextDevPermissions: AppPermissionDefinition = {
  provider: "context-dev",
  groups: [
    { category: "read", tools: read },
    { category: "write", tools: write },
  ],
};
