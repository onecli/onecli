// What a Cloudflare API token may do, as a connection keeps it.
//
// A token is not given permissions when it is connected: they are its
// policies, set in Cloudflare. A token that may read itself (`cloudflare`)
// names the permission groups its policies allow, and Cloudflare's API
// reference names, on each call's page, the groups that call accepts
// ("Accepted token permissions (at least one required)"). What is kept is
// one entry per kind of call the app has tools for that the token holds an
// accepted group of, beside the entry that says Cloudflare was asked.
//
// CLIENT-SAFE: data only.

import type { OAuthPermission } from "./types";
import type { ToolScopes } from "./tool-scopes";

/** In a grant: Cloudflare was asked what the token may do, and answered.
 *  Without it the entries below say nothing, whether they are there or not. */
export const CLOUDFLARE_GRANT_CHECKED = "cloudflare:checked";

interface CloudflareAccess extends OAuthPermission {
  /** The permission groups the call accepts, as its reference page names
   *  them. Holding any one is enough. */
  accepted: readonly string[];
}

/**
 * The kinds of call the app has tools for, each with the groups Cloudflare's
 * reference accepts for it. Listing zones and reading one are not here:
 * the page for the list names a group ("Zone Zone Read") that Cloudflare's
 * list of permissions does not have, so nothing is concluded for them.
 *
 * A description names a permission as the dashboard does, where the person
 * adds it: "Edit" for what the API, and `accepted`, call "Write".
 */
const ACCESS: readonly CloudflareAccess[] = [
  {
    scope: "cloudflare:dns_read",
    name: "Read DNS records",
    description: "The DNS Read or Edit permission",
    access: "read",
    accepted: ["DNS Read", "DNS Write"],
  },
  {
    scope: "cloudflare:dns_write",
    name: "Change DNS records",
    description: "The DNS Edit permission",
    access: "write",
    accepted: ["DNS Write"],
  },
  {
    scope: "cloudflare:workers_read",
    name: "List Workers",
    description: "The Workers Scripts Read or Edit permission",
    access: "read",
    accepted: [
      "Workers Tail Read",
      "Workers Scripts Write",
      "Workers Scripts Read",
      "Workers Admin",
      "Workers Editor",
      "Workers Content Read-Only",
      "Workers Metadata Read-Only",
      "Individual Workers Admin",
      "Individual Workers Editor",
      "Individual Workers Content Read-Only",
      "Individual Workers Metadata Read-Only",
    ],
  },
  {
    scope: "cloudflare:workers_deploy",
    name: "Deploy Workers",
    description: "The Workers Scripts Edit permission",
    access: "write",
    accepted: [
      "Workers Scripts Write",
      "Workers Admin",
      "Workers Editor",
      "Individual Workers Admin",
      "Individual Workers Editor",
    ],
  },
  {
    // An editor of Workers uploads one and does not delete it.
    scope: "cloudflare:workers_delete",
    name: "Delete Workers",
    description: "The Workers Scripts Edit permission",
    access: "write",
    accepted: [
      "Workers Scripts Write",
      "Workers Admin",
      "Individual Workers Admin",
    ],
  },
  {
    scope: "cloudflare:kv_read",
    name: "List KV namespaces",
    description: "The Workers KV Storage Read or Edit permission",
    access: "read",
    accepted: [
      "Workers KV Storage Metadata Read",
      "Workers KV Storage Write",
      "Workers KV Storage Read",
    ],
  },
  {
    scope: "cloudflare:kv_write",
    name: "Write KV values",
    description: "The Workers KV Storage Edit permission",
    access: "write",
    accepted: ["Workers KV Storage Write"],
  },
  {
    scope: "cloudflare:d1_list",
    name: "List D1 databases",
    description: "The D1 Read or D1 Edit permission",
    access: "read",
    accepted: [
      "D1 Metadata Read",
      "AI Search Index Engine",
      "D1 Read",
      "D1 Write",
    ],
  },
  {
    // Cloudflare takes a query with D1 Read: what the SQL may change is
    // not decided by the token's permission for this call.
    scope: "cloudflare:d1_query",
    name: "Query D1 databases",
    description: "The D1 Read or D1 Edit permission",
    access: "write",
    accepted: ["AI Search Index Engine", "D1 Read", "D1 Write"],
  },
  {
    scope: "cloudflare:r2_read",
    name: "List R2 buckets",
    description: "The Workers R2 Storage Read or Edit permission",
    access: "read",
    accepted: [
      "Workers R2 Storage Metadata Read",
      "AI Search Index Engine",
      "Auto Rag Write Run Engine",
      "Workers R2 Storage Write",
      "Workers R2 Storage Read",
    ],
  },
  {
    scope: "cloudflare:pages_read",
    name: "List Pages projects",
    description: "The Pages Read or Edit permission",
    access: "read",
    accepted: ["Pages Metadata Read", "Pages Read", "Pages Write"],
  },
  {
    scope: "cloudflare:cache_purge",
    name: "Purge cache",
    description: "The Cache Purge permission",
    access: "write",
    accepted: ["Cache Purge"],
  },
];

/** What a token can lack, in the words the dashboard shows. */
export const CLOUDFLARE_PERMISSIONS: OAuthPermission[] = ACCESS.map(
  ({ scope, name, description, access }) => ({
    scope,
    name,
    description,
    access,
  }),
);

/**
 * What giving a missing permission would add beside it: every kind of call
 * that each group it is accepted for is accepted for too. A token given
 * DNS Write can read DNS records as well.
 */
export const CLOUDFLARE_INCLUDES: Readonly<Record<string, readonly string[]>> =
  Object.fromEntries(
    ACCESS.map((one) => [
      one.scope,
      ACCESS.filter(
        (other) =>
          other.scope !== one.scope &&
          one.accepted.every((group) => other.accepted.includes(group)),
      ).map((other) => other.scope),
    ]),
  );

/** Zones stay for every token: nothing is concluded for them (`ACCESS`). */
export const CLOUDFLARE_TOOL_SCOPES: ToolScopes = {
  tools: {
    list_zones: [CLOUDFLARE_GRANT_CHECKED],
    get_zone: [CLOUDFLARE_GRANT_CHECKED],
    list_dns_records: ["cloudflare:dns_read"],
    list_workers: ["cloudflare:workers_read"],
    list_kv_namespaces: ["cloudflare:kv_read"],
    list_d1_databases: ["cloudflare:d1_list"],
    list_r2_buckets: ["cloudflare:r2_read"],
    list_pages_projects: ["cloudflare:pages_read"],
    create_dns_record: ["cloudflare:dns_write"],
    update_dns_record: ["cloudflare:dns_write"],
    delete_dns_record: ["cloudflare:dns_write"],
    deploy_worker: ["cloudflare:workers_deploy"],
    delete_worker: ["cloudflare:workers_delete"],
    write_kv: ["cloudflare:kv_write"],
    query_d1: ["cloudflare:d1_query"],
    purge_cache: ["cloudflare:cache_purge"],
  },
};

/**
 * What a grant keeps of a token's permission groups: that Cloudflare was
 * asked, and each kind of call one of the groups is accepted for.
 */
export const cloudflareGrantOf = (groups: readonly string[]): string[] => {
  // Cloudflare's dashboard names a write permission "Edit" ("DNS Edit"),
  // its API "Write". The reference pages give the API's name. Should an
  // answer carry the dashboard's, it is the same permission.
  const held = new Set(
    groups.flatMap((group) =>
      group.endsWith(" Edit")
        ? [group, `${group.slice(0, -" Edit".length)} Write`]
        : [group],
    ),
  );
  return [
    CLOUDFLARE_GRANT_CHECKED,
    ...ACCESS.filter(({ accepted }) =>
      accepted.some((group) => held.has(group)),
    ).map(({ scope }) => scope),
  ];
};
