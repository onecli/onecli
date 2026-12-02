import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  findVaultOrganization,
  isOldWorkspacePath,
  readOldWorkspaceLink,
  resolveOldWorkspaceLink,
  type OldLinkReads,
} from "./old-workspace-redirect";

interface World {
  /** The person's organizations. */
  orgs: readonly string[];
  active?: string;
  /** Vault ids each organization answers 200 for. */
  vaults?: Readonly<Record<string, readonly string[]>>;
  /** Agent id to its vault id, per organization. */
  agents?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** The app ids `/v2/apps` lists. */
  apps?: readonly string[];
}

/** The four `/v2` reads over a small world. Unknown ids answer 404. */
const reads = ({
  orgs,
  active,
  vaults = {},
  agents = {},
  apps = ["gmail", "google-calendar"],
}: World) => {
  const me = vi.fn<OldLinkReads["me"]>(async () => ({
    organizationIds: orgs,
    activeOrganizationId: active ?? orgs[0] ?? "",
  }));
  const vault = vi.fn<OldLinkReads["vault"]>(async (vaultId, orgId) =>
    vaults[orgId]?.includes(vaultId)
      ? { status: 200, id: vaultId }
      : { status: 404 },
  );
  const agent = vi.fn<OldLinkReads["agent"]>(async (agentId, orgId) => {
    const vaultId = agents[orgId]?.[agentId];
    return vaultId === undefined
      ? { status: 404 }
      : { status: 200, id: agentId, vaultId };
  });
  const isApp = vi.fn<OldLinkReads["isApp"]>(async (appId) =>
    apps.includes(appId),
  );
  return { me, vault, agent, isApp };
};

describe("readOldWorkspaceLink", () => {
  it.each([
    ["/w/v1", undefined, null],
    ["/w/v1/", undefined, null],
    ["/w/v1/overview", undefined, null],
    ["/w/v1/settings", undefined, null],
    ["/w/v1/settings/api-key", undefined, null],
    ["/w/v1/something-else", undefined, null],
    ["/w/v1/agents", "agents", null],
    ["/w/v1/agents/", "agents", null],
    ["/w/v1/agents/a1", "agents", "a1"],
    ["/w/v1/agents/a1/connections", "agents", "a1"],
    ["/w/v1/connections", "items", null],
    ["/w/v1/connections/apps/github", "items", null],
    ["/w/v1/connections/vaults/bitwarden", "items", null],
    ["/w/v1/activity", "activity", null],
  ])("%s asks for tab %s and agent %s", (path, tab, askedAgentId) => {
    expect(readOldWorkspaceLink(path)).toEqual({
      askedVaultId: "v1",
      tab,
      askedAgentId,
    });
  });

  it("is null for a path that is not an old workspace URL", () => {
    for (const path of ["/", "/w", "/org/o1", "/o/o1/v/v1", "/workspaces/v1"]) {
      expect(readOldWorkspaceLink(path)).toBeNull();
      expect(isOldWorkspacePath(path)).toBe(false);
    }
  });

  it("does not throw on a segment that does not decode", () => {
    expect(readOldWorkspaceLink("/w/%E0%A4%A")).toBeNull();
    expect(readOldWorkspaceLink("/w/v1/agents/%E0%A4%A")).toEqual({
      askedVaultId: "v1",
      tab: "agents",
      askedAgentId: null,
    });
  });
});

describe("findVaultOrganization", () => {
  it("finds the organization that answers 200", async () => {
    const r = reads({ orgs: ["o1", "o2", "o3"], vaults: { o2: ["v1"] } });
    expect(await findVaultOrganization("v1", r)).toEqual({
      kind: "found",
      orgId: "o2",
      vaultId: "v1",
    });
    expect(r.vault.mock.calls).toEqual([
      ["v1", "o1"],
      ["v1", "o2"],
    ]);
  });

  it("asks in list order when no organization is active (the hosted answer)", async () => {
    const r = reads({ orgs: ["o1", "o2"], vaults: { o2: ["v1"] } });
    r.me.mockResolvedValue({
      organizationIds: ["o1", "o2"],
      activeOrganizationId: null,
    });
    expect(await findVaultOrganization("v1", r)).toEqual({
      kind: "found",
      orgId: "o2",
      vaultId: "v1",
    });
    expect(r.vault.mock.calls).toEqual([
      ["v1", "o1"],
      ["v1", "o2"],
    ]);
  });

  it("asks the active organization first", async () => {
    const r = reads({
      orgs: ["o1", "o2", "o3"],
      active: "o3",
      vaults: { o3: ["v1"] },
    });
    expect(await findVaultOrganization("v1", r)).toMatchObject({
      kind: "found",
      orgId: "o3",
    });
    expect(r.vault).toHaveBeenCalledTimes(1);
  });

  it("is not found after one read per organization, and no more", async () => {
    const r = reads({ orgs: ["o1", "o2", "o3"], vaults: { o1: ["other"] } });
    expect(await findVaultOrganization("v1", r)).toEqual({ kind: "not_found" });
    expect(r.vault).toHaveBeenCalledTimes(3);
  });

  it("treats 403 like 404 and keeps looking", async () => {
    const r = reads({ orgs: ["o1", "o2"], vaults: { o2: ["v1"] } });
    r.vault.mockResolvedValueOnce({ status: 403 });
    expect(await findVaultOrganization("v1", r)).toMatchObject({
      kind: "found",
      orgId: "o2",
    });
  });

  it("never asks an organization the person is not in", async () => {
    // The active id is not one of the memberships: it is not tried.
    const r = reads({
      orgs: ["o1"],
      active: "stranger",
      vaults: { stranger: ["v1"] },
    });
    expect(await findVaultOrganization("v1", r)).toEqual({ kind: "not_found" });
    expect(r.vault.mock.calls).toEqual([["v1", "o1"]]);
  });

  it("asks each organization once when the list repeats one", async () => {
    const r = reads({ orgs: ["o1", "o1", "o2"] });
    await findVaultOrganization("v1", r);
    expect(r.vault).toHaveBeenCalledTimes(2);
  });

  it("makes no vault read for a person with no organization", async () => {
    const r = reads({ orgs: [] });
    expect(await findVaultOrganization("v1", r)).toEqual({ kind: "not_found" });
    expect(r.vault).not.toHaveBeenCalled();
  });

  it.each([0, 401, 429, 500, 503])(
    "stops at once on a %i, with no retry and no further read",
    async (status) => {
      const r = reads({ orgs: ["o1", "o2", "o3"], vaults: { o3: ["v1"] } });
      r.vault.mockResolvedValueOnce({ status });
      expect(await findVaultOrganization("v1", r)).toEqual({ kind: "failed" });
      expect(r.vault).toHaveBeenCalledTimes(1);
    },
  );

  it("stops at once when a read throws", async () => {
    const r = reads({ orgs: ["o1", "o2"], vaults: { o2: ["v1"] } });
    r.vault.mockRejectedValueOnce(new Error("network"));
    expect(await findVaultOrganization("v1", r)).toEqual({ kind: "failed" });
    expect(r.vault).toHaveBeenCalledTimes(1);
  });

  it("fails on a 200 that carries no id", async () => {
    const r = reads({ orgs: ["o1"] });
    r.vault.mockResolvedValueOnce({ status: 200 });
    expect(await findVaultOrganization("v1", r)).toEqual({ kind: "failed" });
  });

  it("fails without a vault read when /v2/me is refused or throws", async () => {
    const refused = reads({ orgs: ["o1"], vaults: { o1: ["v1"] } });
    refused.me.mockResolvedValueOnce(null);
    expect(await findVaultOrganization("v1", refused)).toEqual({
      kind: "failed",
    });
    expect(refused.vault).not.toHaveBeenCalled();

    const thrown = reads({ orgs: ["o1"], vaults: { o1: ["v1"] } });
    thrown.me.mockRejectedValueOnce(new Error("network"));
    expect(await findVaultOrganization("v1", thrown)).toEqual({
      kind: "failed",
    });
    expect(thrown.me).toHaveBeenCalledTimes(1);
  });
});

describe("resolveOldWorkspaceLink", () => {
  const WORLD: World = {
    orgs: ["o1", "o2"],
    vaults: { o2: ["v1", "v2"] },
    agents: { o2: { a1: "v1", a9: "v2" } },
  };

  it.each([
    ["/w/v1", "/o/o2/v/v1"],
    ["/w/v1/overview", "/o/o2/v/v1"],
    ["/w/v1/settings/install", "/o/o2/v/v1"],
    ["/w/v1/connections/apps/github", "/o/o2/v/v1"],
    ["/w/v1/agents", "/o/o2/v/v1?tab=agents"],
    ["/w/v1/activity", "/o/o2/v/v1?tab=activity"],
    ["/w/v1/agents/a1", "/o/o2/a/a1"],
    ["/w/v1/agents/a1/settings", "/o/o2/a/a1"],
  ])("%s goes to %s", async (from, to) => {
    expect(await resolveOldWorkspaceLink(from, reads(WORLD))).toEqual({
      kind: "go",
      href: to,
    });
  });

  it("builds the address from the ids the API returned, not the URL's", async () => {
    const r = reads(WORLD);
    r.vault.mockImplementation(async (_asked, orgId) =>
      orgId === "o2" ? { status: 200, id: "canonical-vault" } : { status: 404 },
    );
    r.agent.mockResolvedValue({
      status: 200,
      id: "canonical-agent",
      vaultId: "canonical-vault",
    });
    expect(await resolveOldWorkspaceLink("/w/V1/activity", r)).toEqual({
      kind: "go",
      href: "/o/o2/v/canonical-vault?tab=activity",
    });
    expect(await resolveOldWorkspaceLink("/w/V1/agents/A1", r)).toEqual({
      kind: "go",
      href: "/o/o2/a/canonical-agent",
    });
  });

  it("a crafted id is only ever a question to the API", async () => {
    const r = reads(WORLD);
    for (const path of [
      "/w/%2F%2Fevil.example",
      "/w/..%2F..%2Fauth%2Flogin/agents",
      "/w/v1%3Ftab%3Dpeople",
    ]) {
      expect(await resolveOldWorkspaceLink(path, r)).toEqual({
        kind: "not_found",
      });
    }
    // A crafted agent id on a real vault: asked, not found, the Agents tab.
    expect(
      await resolveOldWorkspaceLink("/w/v1/agents/..%2F..%2Fauth", r),
    ).toEqual({ kind: "go", href: "/o/o2/v/v1?tab=agents" });
    expect(r.agent).toHaveBeenCalledWith("../../auth", "o2");
  });

  it("an agent that is missing, in another vault or unreadable lands on the Agents tab", async () => {
    const tab = { kind: "go", href: "/o/o2/v/v1?tab=agents" };
    expect(
      await resolveOldWorkspaceLink("/w/v1/agents/nope", reads(WORLD)),
    ).toEqual(tab);
    // a9 exists, in vault v2 of the same organization.
    expect(
      await resolveOldWorkspaceLink("/w/v1/agents/a9", reads(WORLD)),
    ).toEqual(tab);
    const failing = reads(WORLD);
    failing.agent.mockRejectedValueOnce(new Error("network"));
    expect(await resolveOldWorkspaceLink("/w/v1/agents/a1", failing)).toEqual(
      tab,
    );
    const noId = reads(WORLD);
    noId.agent.mockResolvedValueOnce({ status: 200, vaultId: "v1" });
    expect(await resolveOldWorkspaceLink("/w/v1/agents/a1", noId)).toEqual(tab);
  });

  it("asks for the agent only in the organization that holds the vault", async () => {
    const r = reads(WORLD);
    await resolveOldWorkspaceLink("/w/v1/agents/a1", r);
    expect(r.agent.mock.calls).toEqual([["a1", "o2"]]);
  });

  it("a vault in another organization is not found, and no agent is asked", async () => {
    // The vault and the agent exist, in an organization this person is not in.
    const r = reads({
      orgs: ["o1"],
      vaults: { stranger: ["v1"] },
      agents: { stranger: { a1: "v1" } },
    });
    expect(await resolveOldWorkspaceLink("/w/v1/agents/a1", r)).toEqual({
      kind: "not_found",
    });
    expect(r.agent).not.toHaveBeenCalled();
  });

  it("gives the same answer for a missing vault and a failed lookup", async () => {
    const failed = reads(WORLD);
    failed.vault.mockResolvedValueOnce({ status: 500 });
    expect(await resolveOldWorkspaceLink("/w/nope", reads(WORLD))).toEqual({
      kind: "not_found",
    });
    expect(await resolveOldWorkspaceLink("/w/v1", failed)).toEqual({
      kind: "not_found",
    });
  });

  it("leaves every other path alone, and reads nothing for it", async () => {
    const r = reads(WORLD);
    for (const path of ["/", "/o/o1/v/v1", "/org/o1/team", "/account"]) {
      expect(await resolveOldWorkspaceLink(path, r)).toBeNull();
    }
    expect(r.me).not.toHaveBeenCalled();
  });

  it("an id that does not decode is not found, and reads nothing", async () => {
    const r = reads(WORLD);
    expect(await resolveOldWorkspaceLink("/w/%E0%A4%A/agents", r)).toEqual({
      kind: "not_found",
    });
    expect(r.me).not.toHaveBeenCalled();
  });
});

describe("an agent's connect link", () => {
  const WORLD: World = { orgs: ["o1", "o2"], vaults: { o2: ["v1"] } };
  const asked = (app: string) => ({
    app,
    agentId: "ag-1",
    agentName: "linux-0a9",
  });

  it("goes to the app's full-page connect, in the vault the API answered", async () => {
    const r = reads(WORLD);
    expect(
      await resolveOldWorkspaceLink(
        "/w/v1/connections",
        r,
        asked("google-calendar"),
      ),
    ).toEqual({
      kind: "go",
      href: "/app-connect/google-calendar?workspaceId=v1&settingsOrg=o2&agent_id=ag-1&agent_name=linux-0a9",
    });
    // Asked in the organization that holds the vault, and only there.
    expect(r.isApp.mock.calls).toEqual([["google-calendar", "o2"]]);
  });

  // `onecli request openai` names a service with no app: a person adds its
  // key in the vault. The connect page would answer not found.
  it("lands on the vault for a service that is not an app, or a failed read", async () => {
    const vault = { kind: "go", href: "/o/o2/v/v1" };
    expect(
      await resolveOldWorkspaceLink(
        "/w/v1/connections",
        reads(WORLD),
        asked("openai"),
      ),
    ).toEqual(vault);
    const failing = reads(WORLD);
    failing.isApp.mockRejectedValueOnce(new Error("network"));
    expect(
      await resolveOldWorkspaceLink(
        "/w/v1/connections",
        failing,
        asked("gmail"),
      ),
    ).toEqual(vault);
  });

  it("asks nothing about the app when the vault is not the person's", async () => {
    const r = reads({ orgs: ["o1"], vaults: { stranger: ["v1"] } });
    expect(
      await resolveOldWorkspaceLink("/w/v1/connections", r, asked("gmail")),
    ).toEqual({ kind: "not_found" });
    expect(r.isApp).not.toHaveBeenCalled();
  });
});

describe("the old link is switched on", () => {
  // One route mounts it: the catch-all under `/w/<id>`, where every old
  // workspace address without a page of its own lands.
  it("is mounted by the /w/ catch-all page alone", () => {
    const app = join(import.meta.dirname, "..", "..", "app");
    const out = execFileSync(
      "grep",
      [
        "-rlE",
        "--exclude=*.test.tsx",
        "old-workspace-link|OldWorkspaceLink",
        app,
      ],
      { encoding: "utf8" },
    );
    expect(
      out
        .split("\n")
        .filter(Boolean)
        .map((file) => file.slice(app.length)),
    ).toEqual(["/(dashboard)/w/[workspaceId]/[...rest]/page.tsx"]);
  });
});
