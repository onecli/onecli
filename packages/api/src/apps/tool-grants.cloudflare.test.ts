import { describe, expect, it } from "vitest";
import { getAppPermissionDefinition } from "./app-permissions";
import {
  CLOUDFLARE_GRANT_CHECKED,
  CLOUDFLARE_PERMISSIONS,
  cloudflareGrantOf,
} from "./cloudflare-grant";
import {
  missingPermissionTools,
  toolScopesOf,
  ungrantedTools,
} from "./tool-grants";
import { keyGrantOf } from "./missing-permissions";

const toolsOf = (provider: string, category: "read" | "write") =>
  (getAppPermissionDefinition(provider)?.groups ?? [])
    .filter((group) => group.category === category)
    .flatMap((group) => group.tools.map((tool) => tool.id));

const all = [
  ...toolsOf("cloudflare", "read"),
  ...toolsOf("cloudflare", "write"),
];

/** Every entry a grant can hold. */
const ALL = [
  CLOUDFLARE_GRANT_CHECKED,
  ...CLOUDFLARE_PERMISSIONS.map((p) => p.scope),
];

/** The tools each entry is for, per the page of each call. */
const TOOLS_OF: Record<string, string[]> = {
  "cloudflare:dns_read": ["list_dns_records"],
  "cloudflare:dns_write": [
    "create_dns_record",
    "update_dns_record",
    "delete_dns_record",
  ],
  "cloudflare:workers_read": ["list_workers"],
  "cloudflare:workers_deploy": ["deploy_worker"],
  "cloudflare:workers_delete": ["delete_worker"],
  "cloudflare:kv_read": ["list_kv_namespaces"],
  "cloudflare:kv_write": ["write_kv"],
  "cloudflare:d1_list": ["list_d1_databases"],
  "cloudflare:d1_query": ["query_d1"],
  "cloudflare:r2_read": ["list_r2_buckets"],
  "cloudflare:pages_read": ["list_pages_projects"],
  "cloudflare:cache_purge": ["purge_cache"],
};

/** Every token can use these: nothing is concluded for them. */
const ALWAYS = ["list_zones", "get_zone"];

const without = (scope: string) => ALL.filter((s) => s !== scope);

/** The tools a grant leaves usable, in catalog order. */
const usable = (scopes: string[]) => {
  const out = ungrantedTools("cloudflare", scopes);
  return all.filter((tool) => !out.has(tool));
};

/** What a token holding these permission groups is left with. */
const usableWith = (...groups: string[]) => usable(cloudflareGrantOf(groups));

describe("Cloudflare, by the permission groups a token's policies allow", () => {
  it("has a line for every tool, and only for tools the app has", () => {
    const table = toolScopesOf("cloudflare")?.tools ?? {};
    expect(Object.keys(table).sort()).toEqual([...all].sort());
    expect(toolScopesOf("cloudflare")?.read).toBeUndefined();
    expect(toolScopesOf("cloudflare")?.write).toBeUndefined();
  });

  it("names in its lines only what a grant can hold", () => {
    const table = toolScopesOf("cloudflare")?.tools ?? {};
    for (const needs of Object.values(table)) {
      expect(Array.isArray(needs)).toBe(true);
      for (const scope of Array.isArray(needs) ? needs : [])
        expect(ALL).toContain(scope);
    }
    expect(Object.keys(TOOLS_OF).sort()).toEqual(
      CLOUDFLARE_PERMISSIONS.map((p) => p.scope).sort(),
    );
  });

  it("hides nothing from a token that holds everything", () => {
    expect(ungrantedTools("cloudflare", ALL).size).toBe(0);
    expect(missingPermissionTools("cloudflare", ALL)).toEqual([]);
  });

  it("concludes nothing from a grant that is not known", () => {
    for (const grant of [[], null, undefined]) {
      expect(ungrantedTools("cloudflare", grant).size).toBe(0);
      expect(missingPermissionTools("cloudflare", grant)).toEqual([]);
    }
  });

  // A grant without the mark was not read from Cloudflare.
  it("concludes nothing from a grant without the checked mark", () => {
    const unchecked = ["cloudflare:dns_read"];
    expect(ungrantedTools("cloudflare", unchecked).size).toBe(0);
    expect(missingPermissionTools("cloudflare", unchecked)).toEqual([]);
  });

  it.each(Object.entries(TOOLS_OF))(
    "without %s: only %j are out",
    (scope, tools) => {
      expect([...ungrantedTools("cloudflare", without(scope))]).toEqual(tools);
      const missing = missingPermissionTools("cloudflare", without(scope));
      expect(missing.map((p) => p.scope)).toEqual([scope]);
      expect(missing[0]?.tools).toEqual(tools);
    },
  );

  it.each(Object.entries(TOOLS_OF))(
    "only %s: %j work, with the zones",
    (scope, tools) => {
      expect(usable([CLOUDFLARE_GRANT_CHECKED, scope]).sort()).toEqual(
        [...ALWAYS, ...tools].sort(),
      );
    },
  );

  it("leaves the zones to a token that holds nothing the app has tools for", () => {
    expect(usable([CLOUDFLARE_GRANT_CHECKED])).toEqual(ALWAYS);
    const missing = missingPermissionTools("cloudflare", [
      CLOUDFLARE_GRANT_CHECKED,
    ]);
    expect(missing.map((p) => p.scope)).toEqual(Object.keys(TOOLS_OF));
    // A permission is given with what it brings: DNS Write reads DNS too.
    const includes = keyGrantOf("cloudflare")?.includes ?? {};
    for (const permission of missing)
      expect([...permission.tools].sort()).toEqual(
        [permission.scope, ...(includes[permission.scope] ?? [])]
          .flatMap((scope) => TOOLS_OF[scope] ?? [])
          .sort(),
      );
    expect(missing.map((p) => p.name)).toContain("Read DNS records");
  });

  it("says what each permission brings with it", () => {
    const includes = keyGrantOf("cloudflare")?.includes ?? {};
    expect(includes["cloudflare:dns_write"]).toEqual(["cloudflare:dns_read"]);
    expect(includes["cloudflare:dns_read"]).toEqual([]);
    expect(includes["cloudflare:kv_write"]).toEqual(["cloudflare:kv_read"]);
    expect(includes["cloudflare:cache_purge"]).toEqual([]);
    // Nothing brings itself.
    for (const [scope, brought] of Object.entries(includes))
      expect(brought).not.toContain(scope);
  });
});

describe("Cloudflare, from the groups as its reference names them", () => {
  it("DNS Read lists records and changes none", () => {
    expect(usableWith("DNS Read")).toEqual([...ALWAYS, "list_dns_records"]);
  });

  it("DNS Write lists records too", () => {
    expect(usableWith("DNS Write")).toEqual([
      ...ALWAYS,
      "list_dns_records",
      "create_dns_record",
      "update_dns_record",
      "delete_dns_record",
    ]);
  });

  it("Workers Scripts Read lists Workers only", () => {
    expect(usableWith("Workers Scripts Read")).toEqual([
      ...ALWAYS,
      "list_workers",
    ]);
  });

  it("Workers Scripts Write lists, deploys and deletes", () => {
    expect(usableWith("Workers Scripts Write")).toEqual([
      ...ALWAYS,
      "list_workers",
      "deploy_worker",
      "delete_worker",
    ]);
  });

  it("Workers Editor deploys and does not delete", () => {
    expect(usableWith("Workers Editor")).toEqual([
      ...ALWAYS,
      "list_workers",
      "deploy_worker",
    ]);
  });

  it("Workers KV Storage Read lists namespaces and writes no value", () => {
    expect(usableWith("Workers KV Storage Read")).toEqual([
      ...ALWAYS,
      "list_kv_namespaces",
    ]);
    expect(usableWith("Workers KV Storage Write")).toEqual([
      ...ALWAYS,
      "list_kv_namespaces",
      "write_kv",
    ]);
  });

  it("D1 Read lists databases and queries them", () => {
    expect(usableWith("D1 Read")).toEqual([
      ...ALWAYS,
      "list_d1_databases",
      "query_d1",
    ]);
    expect(usableWith("D1 Metadata Read")).toEqual([
      ...ALWAYS,
      "list_d1_databases",
    ]);
  });

  it("R2, Pages and the cache each have their own", () => {
    expect(usableWith("Workers R2 Storage Read")).toEqual([
      ...ALWAYS,
      "list_r2_buckets",
    ]);
    expect(usableWith("Pages Read")).toEqual([
      ...ALWAYS,
      "list_pages_projects",
    ]);
    expect(usableWith("Cache Purge")).toEqual([...ALWAYS, "purge_cache"]);
  });

  it("gives nothing for a name the reference does not accept", () => {
    expect(usableWith("DNS Admin", "Zone Read", "Stream Write")).toEqual(
      ALWAYS,
    );
  });

  // The dashboard's screen says "Edit" where the API says "Write". Read as
  // the same, so a token named the dashboard's way never loses a tool.
  it('reads the dashboard\'s "Edit" as the API\'s "Write"', () => {
    expect(usableWith("DNS Edit")).toEqual(usableWith("DNS Write"));
    expect(usableWith("DNS Edit")).not.toEqual(ALWAYS);
  });
});
