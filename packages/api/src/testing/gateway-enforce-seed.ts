/**
 * Seeds the fixtures the gateway's in-crate enforce tests read
 * (`apps/gateway/crates/policy-engine/src/enforce_pg_test.rs`).
 *
 * Type-safe on purpose: every row — including the nested policy targets, whose
 * array is typed straight from Prisma — goes through the generated `@onecli/db`
 * client, so a renamed/removed/retyped schema COLUMN breaks `pnpm --filter
 * @onecli/api check-types`. What compile-checking does NOT cover: enum-like string
 * VALUES. `action`/`status`/`source` are plain `String` in Prisma with no CHECK, so
 * a bad value there is caught not by the compiler but by the consuming Rust enforce
 * test (e.g. a wrong `status` yields zero published rows → the test fails loudly in
 * CI). Only `scope` and `kind` are additionally CHECK-guarded at insert
 * (`policy_rules_scope_shape`, `policy_rule_targets_kind_shape`).
 *
 * Idempotent and isolated: every fixture id carries the `gwenf-` prefix, and we
 * delete-then-create in FK order. Other gateway DB tests own their own prefixes and
 * only scoped-delete their own rows (no global wipe), so fixtures never collide.
 *
 * Run (DATABASE_URL must point at the target Postgres; the client reads it at import):
 *   pnpm --filter @onecli/api-server exec tsx \
 *     ../../packages/api/src/testing/gateway-enforce-seed.ts
 */
import { db, Prisma } from "@onecli/db";
import { pathToFileURL } from "node:url";
import { catalogBlocksUnlisted } from "../apps/app-permissions/validate";
import {
  toolClassesOf,
  withVaultPolicyTx,
  writeServicePermissionsInTx,
} from "../services/permission-service";
import type { PermissionLevel } from "../services/permission-service";
import { vaultAccessProfileCreate } from "../services/access-profile-service";
import { initPolicyValidator, initRuleActionGate } from "../providers";

// This is a standalone script — nothing runs `ensureEditionDefaults()`, and CI
// executes it with the cloud edition env, where an uninjected provider read
// fails loudly. Fixture authoring is not an entitlement subject: inject the
// permissive seams explicitly (the same implicit defaults the seed ran with
// before the provider slots became fail-loud).
initRuleActionGate({ assertAllowed: async () => {} });
initPolicyValidator({ validate: async () => {} });

/** Shared fixture id prefix — the Rust test resolves rows by these exact ids. */
const P = "gwenf-";
export const FIXTURE = {
  org: `${P}org`,
  workspace: `${P}ws`,
  workspaceFence: `${P}ws-b`,
  // The vault's access profile: the permissions below name it, and every
  // agent session on the vault is matched through it.
  profile: `${P}profile`,
  secretOpenai: `${P}sec-openai`,
  // An API-KEY-mode OpenAI secret: the host expansion is OAuth-only (#490), so
  // this one must resolve to exactly its stored host — the differential that
  // makes the metadata gating falsifiable through the real SQL loader.
  secretOpenaiKey: `${P}sec-openai-key`,
  connGithub: `${P}conn-github`,
  // A SECOND github connection: with one, per-connection and per-provider
  // decision semantics are indistinguishable — the sibling makes the pg
  // differential falsifiable (block binds to connGithub, not connGithub2).
  connGithub2: `${P}conn-github2`,
  // A calendar connection whose PERMISSIONS are written by the REAL permission
  // compiler below — the enforce test then proves the gateway enforces genuine
  // service output, not hand-mirrored rows.
  connGcal: `${P}conn-gcal`,
  // A THIRD github connection carrying the GraphQL-discrimination permissions
  // (queries allowed, mutations in the blocked complement) - separate from
  // connGithub/connGithub2 so the per-connection differential above stays
  // undisturbed. The enforce test decides real bodies against it.
  connGhGraphql: `${P}conn-gh-graphql`,
} as const;

/** Delete every `gwenf-` row, children before parents. */
const reset = async (): Promise<void> => {
  await db.policyRuleTarget.deleteMany({ where: { id: { startsWith: P } } });
  await db.policyRuleIdentity.deleteMany({ where: { id: { startsWith: P } } });
  await db.policyRuleV2.deleteMany({ where: { id: { startsWith: P } } });
  await db.appConnection.deleteMany({ where: { id: { startsWith: P } } });
  await db.secret.deleteMany({ where: { id: { startsWith: P } } });
  await db.workspace.deleteMany({ where: { id: { startsWith: P } } });
  await db.organization.deleteMany({ where: { id: { startsWith: P } } });
};

/**
 * One app service's permissions on the vault under test, through the real
 * writer: the named tools at their level, every other tool of the catalog
 * at never, and a request no tool describes at the level this seed picks
 * for it: never for a catalog marked `unlisted: "block"` (AWS), else ask.
 * That is the seed's choice for its tests, not a rule of the product: the
 * permission write takes any level there.
 */
const setPermissions = async (
  connectionId: string,
  provider: string,
  levels: { allow: string[]; ask: string[] },
): Promise<void> => {
  const base: PermissionLevel = catalogBlocksUnlisted(provider)
    ? "never"
    : "ask";
  const tools = [...toolClassesOf(provider).keys()].flatMap((tool) => {
    const level: PermissionLevel = levels.allow.includes(tool)
      ? "allow"
      : levels.ask.includes(tool)
        ? "ask"
        : "never";
    // A tool at the base level needs no row of its own.
    return level === base ? [] : [{ tool, level }];
  });
  await withVaultPolicyTx(FIXTURE.workspace, null, (tx) =>
    writeServicePermissionsInTx(
      tx,
      FIXTURE.org,
      FIXTURE.workspace,
      { table: "connection", id: connectionId, provider },
      { service: base, tools },
      null,
    ),
  );
};

const seed = async (): Promise<void> => {
  // Org + the workspace under test + a second workspace as the cross-workspace fence control.
  await db.organization.create({
    data: {
      id: FIXTURE.org,
      name: FIXTURE.org,
      slug: FIXTURE.org,
    },
  });
  await db.workspace.create({
    data: {
      id: FIXTURE.workspace,
      name: FIXTURE.workspace,
      organizationId: FIXTURE.org,
      // The profile's id is fixed, so the Rust test can name it.
      accessProfile: {
        create: {
          organization: { connect: { id: FIXTURE.org } },
          profile: {
            create: {
              id: FIXTURE.profile,
              organization: { connect: { id: FIXTURE.org } },
            },
          },
        },
      },
    },
  });
  await db.workspace.create({
    data: {
      id: FIXTURE.workspaceFence,
      name: FIXTURE.workspaceFence,
      organizationId: FIXTURE.org,
      accessProfile: vaultAccessProfileCreate(FIXTURE.org),
    },
  });

  // An OAuth-mode OpenAI secret: enforcement must cover EVERY host its ChatGPT
  // credential injects on, not just the stored one (the Fix-C asymmetry). The
  // authMode metadata is what the gateway's `secret_host_patterns` gates the
  // expansion on (#490). No encrypted value needed — the enforce loaders read
  // only host_pattern/type/scope/metadata, never the ciphertext.
  await db.secret.create({
    data: {
      id: FIXTURE.secretOpenai,
      name: "gwenf openai",
      type: "openai",
      hostPattern: "api.openai.com",
      scope: "workspace",
      workspaceId: FIXTURE.workspace,
      metadata: { authMode: "oauth" },
    },
  });

  // The API-key-mode sibling: same type, same stored host, api-key metadata —
  // its resolved host set must stay exactly ["api.openai.com"].
  await db.secret.create({
    data: {
      id: FIXTURE.secretOpenaiKey,
      name: "gwenf openai key",
      type: "openai",
      hostPattern: "api.openai.com",
      scope: "workspace",
      workspaceId: FIXTURE.workspace,
      metadata: { authMode: "api-key" },
    },
  });

  // TWO GitHub connections: `rule-github-conn` names only the first, so the
  // enforce test can prove the decision binds to the winning connection (the
  // sibling sails past the block).
  await db.appConnection.create({
    data: {
      id: FIXTURE.connGithub,
      provider: "github",
      scope: "workspace",
      status: "connected",
      workspaceId: FIXTURE.workspace,
    },
  });
  await db.appConnection.create({
    data: {
      id: FIXTURE.connGithub2,
      provider: "github",
      scope: "workspace",
      status: "connected",
      workspaceId: FIXTURE.workspace,
    },
  });
  await db.appConnection.create({
    data: {
      id: FIXTURE.connGcal,
      provider: "google-calendar",
      scope: "workspace",
      status: "connected",
      workspaceId: FIXTURE.workspace,
    },
  });
  await db.appConnection.create({
    data: {
      id: FIXTURE.connGhGraphql,
      provider: "github",
      scope: "workspace",
      status: "connected",
      workspaceId: FIXTURE.workspace,
    },
  });

  // Workspace-scope rules, first-match by priority — seeded as DRAFTS (gen 0);
  // the permission write below publishes the whole draft into generation 1
  // (its atomic write+publish), so the published set is genuine service output
  // rather than hand-written published rows. Each rule carries its target(s)
  // as a nested create. Empty targets on the terminal Default Rule = "any
  // destination".
  const rule = (
    id: string,
    priority: number,
    action: "allow" | "block",
    isDefault: boolean,
    // Typed from Prisma (not hand-rolled) so a renamed/dropped target column is
    // caught at these call sites' object literals, not only at runtime.
    targets: Prisma.PolicyRuleTargetUncheckedCreateWithoutRuleInput[],
    enabled = true,
  ) =>
    db.policyRuleV2.create({
      data: {
        id: `${P}${id}`,
        scope: "workspace",
        workspaceId: FIXTURE.workspace,
        status: "draft",
        generation: 0,
        enabled,
        isDefault,
        source: isDefault ? "default" : "custom",
        priority,
        name: id,
        action,
        targets: targets.length ? { create: targets } : undefined,
      },
    });

  await rule("rule-gmail", 1, "block", false, [
    { id: `${P}t-gmail`, kind: "app", appProvider: "gmail" },
  ]);
  await rule("rule-openai", 2, "block", false, [
    { id: `${P}t-openai`, kind: "secret", secretId: FIXTURE.secretOpenai },
  ]);
  await rule("rule-datadog", 3, "block", false, [
    { id: `${P}t-datadog`, kind: "app", appProvider: "datadog" },
  ]);
  await rule("rule-github-conn", 4, "block", false, [
    {
      id: `${P}t-ghconn`,
      kind: "connection",
      appConnectionId: FIXTURE.connGithub,
    },
  ]);
  await rule("rule-network", 5, "block", false, [
    { id: `${P}t-net`, kind: "network", hostPattern: "blocked.example.com" },
  ]);
  // A DISABLED block rule. The `enabled` filter lives only in the loaders' SQL,
  // so nothing else would notice if that predicate were dropped — and dropping it
  // would silently start enforcing every rule a user had switched off.
  await rule(
    "rule-disabled",
    6,
    "block",
    false,
    [
      {
        id: `${P}t-disabled`,
        kind: "network",
        hostPattern: "disabled.example.com",
      },
    ],
    false,
  );
  await rule("rule-default", 100, "allow", true, []);

  // The calendar permissions, written by the REAL permission service (allow
  // list_events, ask create_event. delete_event and every other tool are
  // never, and a request no tool describes takes the app's own level for
  // those). Its publish snapshots the ENTIRE draft above into generation 1,
  // so the active published set is exactly what the service produces in
  // production.
  await setPermissions(FIXTURE.connGcal, "google-calendar", {
    allow: ["list_events"],
    ask: ["create_event"],
  });

  // The GraphQL-discrimination permissions - the Manage-permissions scenario
  // the classifier exists for, authored by the REAL service: GraphQL queries
  // (and search) allowed; graphql_mutation, create_pull, and every other
  // github tool land in the blocked complement. The enforce test then decides
  // real request bodies against the exact rows production would write.
  // `search` (/search/*) is the allowed REST tool because no other github
  // tool's path covers it: the vault's permission rows go in catalog order,
  // so a narrow tool under a broader blocked one (`list_pulls` under
  // `get_repo`) is decided by the broader one.
  await setPermissions(FIXTURE.connGhGraphql, "github", {
    allow: ["graphql_query", "search"],
    ask: [],
  });

  // The FENCE workspace gets its OWN distinct rule (a block on a host ws-A never
  // mentions), so the cross-workspace isolation test depends on a POPULATED second
  // workspace and can prove isolation in BOTH directions — ws-A's rules don't reach
  // ws-B, and ws-B's rule doesn't reach ws-A.
  await db.policyRuleV2.create({
    data: {
      id: `${P}rule-fence-b`,
      scope: "workspace",
      workspaceId: FIXTURE.workspaceFence,
      status: "published",
      generation: 1,
      enabled: true,
      isDefault: false,
      source: "custom",
      priority: 1,
      name: "rule-fence-b",
      action: "block",
      targets: {
        create: [
          {
            id: `${P}t-fence-b`,
            kind: "network",
            hostPattern: "fence-only.example.com",
          },
        ],
      },
    },
  });
};

/** Wipe every fixture row, then write them again. What `main` runs, exported
 * so a pg suite can drive the real seed and check what it writes. */
export const seedGatewayEnforceFixtures = async (): Promise<void> => {
  await reset();
  await seed();
};

/** Wipe every fixture row, for a pg suite's cleanup. */
export const resetGatewayEnforceFixtures = reset;

const main = async (): Promise<void> => {
  await seedGatewayEnforceFixtures();
  console.log(
    `seeded gateway enforce fixtures (prefix "${P}") into ${FIXTURE.org}/${FIXTURE.workspace}`,
  );
  await db.$disconnect();
};

// Only run when invoked directly (tsx …/gateway-enforce-seed.ts), never on import —
// the module is reachable via `@onecli/api/testing/*`, and importing it must not wipe+reseed.
const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main().catch(async (err: unknown) => {
    console.error("gateway-enforce-seed failed:", err);
    await db.$disconnect();
    process.exit(1);
  });
}
