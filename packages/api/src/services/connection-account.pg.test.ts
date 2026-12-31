import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { proofDatabaseUrl } from "../testing/pg-proof";

// The account hint is read with the caller's own vault or organization in
// the query. This plants a connection in another organization and proves
// its account is never named, against a real PostgreSQL.

const url = proofDatabaseUrl();
let db: typeof import("@onecli/db").db;
let hint: typeof import("./connection-account").connectionAccountHint;
let signIn: typeof import("./connection-account").signInAccount;
let links: typeof import("../providers/hooks/service-link-hooks").initServiceLinkHooks;

const P = "account-hint-";
const org = `${P}org`;
const foreign = `${P}foreign`;
const ws = `${P}ws`;
const sibling = `${P}sibling-ws`;
const foreignWs = `${P}foreign-ws`;

const seed = (
  id: string,
  at: { workspaceId: string } | { organizationId: string },
  more: { provider?: string; username?: string; deletedAt?: Date } = {},
) =>
  db.appConnection.create({
    data: {
      id: `${P}${id}`,
      provider: more.provider ?? "gmail",
      metadata: { username: more.username ?? `${id}@acme.example` },
      deletedAt: more.deletedAt ?? null,
      ...("workspaceId" in at
        ? { workspaceId: at.workspaceId }
        : { organizationId: at.organizationId, scope: "organization" }),
    },
  });

const clean = () =>
  db.appConnection.deleteMany({ where: { id: { startsWith: P } } });

beforeAll(async () => {
  if (!url) return;
  process.env.DATABASE_URL = url;
  ({ db } = await import("@onecli/db"));
  ({ connectionAccountHint: hint, signInAccount: signIn } =
    await import("./connection-account"));
  ({ initServiceLinkHooks: links } =
    await import("../providers/hooks/service-link-hooks"));
  await clean();
  await db.organization.createMany({
    data: [org, foreign].map((id) => ({ id, name: id, slug: id })),
    skipDuplicates: true,
  });
  await db.workspace.createMany({
    data: [
      { id: ws, name: ws, organizationId: org },
      { id: sibling, name: sibling, organizationId: org },
      { id: foreignWs, name: foreignWs, organizationId: foreign },
    ],
    skipDuplicates: true,
  });
  await seed("mine", { workspaceId: ws });
  await seed("sibling", { workspaceId: sibling });
  await seed("foreign", { workspaceId: foreignWs });
  await seed("shared", { organizationId: org });
  await seed("foreign-shared", { organizationId: foreign });
  await seed("gone", { workspaceId: ws }, { deletedAt: new Date() });
  await seed("other-app", { workspaceId: ws }, { provider: "google-drive" });
  await seed("no-address", { workspaceId: ws }, { username: "sam" });
});

afterAll(async () => {
  if (!url) return;
  await clean();
  await db.workspace.deleteMany({
    where: { id: { in: [ws, sibling, foreignWs] } },
  });
  await db.organization.deleteMany({ where: { id: { in: [org, foreign] } } });
  await db.$disconnect();
});

describe.skipIf(!url)("connectionAccountHint, against PostgreSQL", () => {
  const vault = { workspaceId: ws };

  it("names the account of the vault's own connection", async () => {
    expect(await hint(vault, "gmail", `${P}mine`)).toBe("mine@acme.example");
  });

  it("names nothing for another organization's connection, or a sibling vault's", async () => {
    // The planted rows exist and hold an address: only the fence hides them.
    expect(await hint(vault, "gmail", `${P}foreign`)).toBeUndefined();
    expect(await hint(vault, "gmail", `${P}foreign-shared`)).toBeUndefined();
    expect(await hint(vault, "gmail", `${P}sibling`)).toBeUndefined();
    expect(await hint({ workspaceId: foreignWs }, "gmail", `${P}foreign`)).toBe(
      "foreign@acme.example",
    );
  });

  it("keeps a vault and its organization's shared connections apart", async () => {
    const organization = { organizationId: org };
    expect(await hint(organization, "gmail", `${P}shared`)).toBe(
      "shared@acme.example",
    );
    // An organization's sign-in names no vault's connection, nor another
    // organization's shared one. A vault's names no shared one.
    expect(await hint(organization, "gmail", `${P}mine`)).toBeUndefined();
    expect(
      await hint(organization, "gmail", `${P}foreign-shared`),
    ).toBeUndefined();
    expect(await hint(vault, "gmail", `${P}shared`)).toBeUndefined();
  });

  it("names nothing for a deleted connection, another app's, or one with no address", async () => {
    expect(await hint(vault, "gmail", `${P}gone`)).toBeUndefined();
    expect(await hint(vault, "gmail", `${P}other-app`)).toBeUndefined();
    expect(await hint(vault, "gmail", `${P}no-address`)).toBeUndefined();
    expect(await hint(vault, "gmail", `${P}never-made`)).toBeUndefined();
  });

  it("asks for a choice of account only where this vault has one of the app", async () => {
    const at = { ...vault, organizationId: org };
    expect(await signIn(at, "gmail", undefined)).toEqual({
      chooseAccount: true,
    });
    // Another organization, a sibling vault and the organization's shared
    // ones have a Calendar. This vault has none, and is told of none.
    for (const [id, at] of [
      ["foreign-cal", { workspaceId: foreignWs }],
      ["sibling-cal", { workspaceId: sibling }],
      ["shared-cal", { organizationId: org }],
    ] as const)
      await seed(id, at, { provider: "google-calendar" });
    await seed(
      "gone-cal",
      { workspaceId: ws },
      { provider: "google-calendar", deletedAt: new Date() },
    );
    expect(await signIn(at, "google-calendar", undefined)).toEqual({});

    // Shared with this vault, it counts. The build's answer is an id: one of
    // another organization's would still not be read.
    let linked = [`${P}foreign-cal`, `${P}foreign-shared-cal`];
    await seed(
      "foreign-shared-cal",
      { organizationId: foreign },
      { provider: "google-calendar" },
    );
    links({ linkedServiceIds: async () => linked });
    expect(await signIn(at, "google-calendar", undefined)).toEqual({});
    linked = [`${P}shared-cal`];
    expect(await signIn(at, "google-calendar", undefined)).toEqual({
      chooseAccount: true,
    });
    links(null);
  });
});
