import { describe, expect, it } from "vitest";
import {
  agentPagePath,
  agentPath,
  agentSectionPath,
  agentsPath,
  connectedAgentPath,
  connectionsPath,
  hasWorkspaceContext,
  isAgentPagePath,
  isDashboardPath,
  isOnboardingPath,
  isOrgScopedPath,
  onboardingPath,
  isScreensPath,
  itemPath,
  matchAgentPage,
  ORG_PATH_RE,
  screenPath,
  screensOrgId,
  screensVaultId,
  sharedItemPath,
  sharedItemsPath,
  vaultPath,
  vaultsPath,
  vaultTabFrom,
  orgHomePath,
  withWorkspacePrefix,
  workspacePath,
} from "./navigation";

describe("isDashboardPath", () => {
  it("is the home page and every workspace, org and account URL", () => {
    for (const path of [
      "/",
      "/w/abc",
      "/w/abc/agents/ag/connections",
      "/org/o1/workspaces",
      "/org",
      "/account",
      "/account/preferences",
    ]) {
      expect(isDashboardPath(path)).toBe(true);
    }
  });

  it("is never a sign-in, onboarding or join page, nor a look-alike prefix", () => {
    for (const path of [
      "/auth/login",
      "/auth/signup",
      "/onboarding",
      "/join",
      "/create-org",
      "/workspaces",
      "/organic",
      "/accounts",
    ]) {
      expect(isDashboardPath(path)).toBe(false);
    }
  });

  it("is not the first-run steps, which draw their own page under /o/<id>", () => {
    expect(isDashboardPath("/o/o1/onboarding")).toBe(false);
    expect(isDashboardPath("/o/o1/onboarding/")).toBe(false);
    // Every other screen under the organization still is.
    for (const path of [
      "/o/o1",
      "/o/o1/vaults",
      "/o/o1/onboardings",
      "/o/o1/v/onboarding",
      "/o/onboarding",
    ]) {
      expect(isDashboardPath(path)).toBe(true);
    }
  });
});

describe("the first-run steps' address", () => {
  it("is under the organization, so calls from it are scoped by the address", () => {
    const path = onboardingPath("o1", "v1");
    expect(path).toBe("/o/o1/onboarding?vault=v1");
    const pathname = path.split("?")[0] ?? "";
    expect(isOnboardingPath(pathname)).toBe(true);
    expect(isOrgScopedPath(pathname)).toBe(true);
    expect(ORG_PATH_RE.exec(pathname)?.[1]).toBe("o1");
  });

  it("keeps an odd id inside its own part of the address", () => {
    expect(onboardingPath("a/b", "v 1&x=2")).toBe(
      "/o/a%2Fb/onboarding?vault=v+1%26x%3D2",
    );
  });

  it("says when the approval page sent the person on", () => {
    expect(onboardingPath("o1", "v1", "terminal")).toBe(
      "/o/o1/onboarding?vault=v1&from=terminal",
    );
  });

  it("matches only that page", () => {
    for (const path of [
      "/onboarding",
      "/o/o1",
      "/o/o1/onboardings",
      "/org/o1/onboarding",
      "/w/w1/onboarding",
      "/o//onboarding",
    ]) {
      expect(isOnboardingPath(path)).toBe(false);
    }
  });
});

describe("isOrgScopedPath", () => {
  it("is every workspace and org URL, and never the account's", () => {
    expect(isOrgScopedPath("/w/abc/agents/a1/connections")).toBe(true);
    expect(isOrgScopedPath("/org/o1/team")).toBe(true);
    expect(isOrgScopedPath("/org/o1")).toBe(true);
    expect(isOrgScopedPath("/account")).toBe(false);
    expect(isOrgScopedPath("/account/preferences")).toBe(false);
    expect(isOrgScopedPath("/")).toBe(false);
    expect(isOrgScopedPath("/org")).toBe(false);
    expect(isOrgScopedPath("/workspaces")).toBe(false);
  });
});

describe("the short /o form", () => {
  it("names its organization like /org does", () => {
    expect("/o/o1".match(ORG_PATH_RE)?.[1]).toBe("o1");
    expect("/o/o1/v/v1".match(ORG_PATH_RE)?.[1]).toBe("o1");
    expect("/org/o1/team".match(ORG_PATH_RE)?.[1]).toBe("o1");
    expect(isOrgScopedPath("/o/o1/vaults")).toBe(true);
    expect(isDashboardPath("/o/o1")).toBe(true);
  });

  it("is never a look-alike prefix or a bare /o", () => {
    for (const path of ["/o", "/onboarding", "/oo/o1", "/organic/o1"]) {
      expect(path.match(ORG_PATH_RE)).toBeNull();
      expect(isScreensPath(path)).toBe(false);
    }
    expect(isDashboardPath("/onboarding")).toBe(false);
  });

  it("only /o draws the new shell", () => {
    expect(isScreensPath("/o/o1")).toBe(true);
    expect(isScreensPath("/o/o1/a/a1")).toBe(true);
    expect(isScreensPath("/org/o1/team")).toBe(false);
    expect(isScreensPath("/w/abc")).toBe(false);
  });

  it("reads the organization a 3.0 screen names, and none elsewhere", () => {
    expect(screensOrgId("/o/o1")).toBe("o1");
    expect(screensOrgId("/o/o1/v/v1")).toBe("o1");
    expect(screensOrgId("/org/o1/team")).toBeNull();
    expect(screensOrgId("/w/abc")).toBeNull();
    expect(screensOrgId("/o")).toBeNull();
  });

  it("decodes the id once, so building a path from it does not encode twice", () => {
    expect(screensOrgId("/o/a%2Fb/vaults")).toBe("a/b");
    expect(screenPath(screensOrgId("/o/a%2Fb/vaults") ?? "", "vaults")).toBe(
      "/o/a%2Fb/vaults",
    );
    // A broken escape names no organization: no sidebar, no crash.
    expect(screensOrgId("/o/%E0%A4%A/vaults")).toBeNull();
  });
});

describe("the 3.0 screens' paths", () => {
  it("spells each screen as the plan's URL table does", () => {
    expect(screenPath("o1")).toBe("/o/o1");
    expect(screenPath("o1", "vaults")).toBe("/o/o1/vaults");
    expect(screenPath("o1", "agents")).toBe("/o/o1/agents");
    expect(screenPath("o1", "usage")).toBe("/o/o1/usage");
    expect(screenPath("o1", "activity")).toBe("/o/o1/activity");
    expect(screenPath("o1", "settings")).toBe("/o/o1/settings");
    expect(vaultPath("o1", "v1")).toBe("/o/o1/v/v1");
    expect(vaultPath("o1", "v1", "items")).toBe("/o/o1/v/v1");
    expect(vaultPath("o1", "v1", "agents")).toBe("/o/o1/v/v1?tab=agents");
    expect(itemPath("o1", "i1")).toBe("/o/o1/i/i1");
    expect(connectedAgentPath("o1", "a1")).toBe("/o/o1/a/a1");
  });

  it("percent-encodes ids so a crafted value cannot splice segments", () => {
    expect(screenPath("../x", "vaults")).toBe("/o/..%2Fx/vaults");
    expect(vaultPath("o1", "v1?tab=people")).toBe("/o/o1/v/v1%3Ftab%3Dpeople");
    expect(itemPath("o1", "../../auth/login")).toBe(
      "/o/o1/i/..%2F..%2Fauth%2Flogin",
    );
    expect(connectedAgentPath("o1", "a/b")).toBe("/o/o1/a/a%2Fb");
  });

  it("puts a vault tab's page in the query, after the tab", () => {
    expect(vaultPath("o1", "v1", "items", { cursor: null })).toBe("/o/o1/v/v1");
    expect(vaultPath("o1", "v1", "items", { cursor: "c2" })).toBe(
      "/o/o1/v/v1?cursor=c2",
    );
    expect(vaultPath("o1", "v1", "agents", { cursor: "c2" })).toBe(
      "/o/o1/v/v1?tab=agents&cursor=c2",
    );
    expect(vaultPath("o1", "v1", "agents", { q: "qa", cursor: "c2" })).toBe(
      "/o/o1/v/v1?tab=agents&cursor=c2&q=qa",
    );
    expect(vaultPath("o1", "v1", "agents", { q: "" })).toBe(
      "/o/o1/v/v1?tab=agents",
    );
    // A cursor cannot add a parameter or leave the path.
    const url = new URL(
      vaultPath("o1", "v1", "items", { cursor: "c&tab=people#/x" }),
      "http://x",
    );
    expect(url.pathname).toBe("/o/o1/v/v1");
    expect(url.searchParams.get("cursor")).toBe("c&tab=people#/x");
    expect(url.searchParams.get("tab")).toBeNull();
    expect(url.hash).toBe("");
  });

  it("puts the Agents list's filter, search and page in the query, and none when empty", () => {
    expect(agentsPath("o1")).toBe("/o/o1/agents");
    expect(agentsPath("o1", { vault: null, q: "", cursor: null })).toBe(
      "/o/o1/agents",
    );
    expect(agentsPath("o1", { vault: "v1", q: "qa", cursor: "c2" })).toBe(
      "/o/o1/agents?vault=v1&q=qa&cursor=c2",
    );
    // What a person types, or a vault id, cannot add a parameter or leave
    // the path.
    const url = new URL(
      agentsPath("a/b", { vault: "v&cursor=x", q: "a#/../y" }),
      "http://x",
    );
    expect(url.pathname).toBe("/o/a%2Fb/agents");
    expect(url.hash).toBe("");
    expect(url.searchParams.get("vault")).toBe("v&cursor=x");
    expect(url.searchParams.get("q")).toBe("a#/../y");
    expect(url.searchParams.get("cursor")).toBeNull();
  });

  it("puts the vault list's search and page in the query, and neither when empty", () => {
    expect(vaultsPath("o1")).toBe("/o/o1/vaults");
    expect(vaultsPath("o1", { q: "", cursor: null })).toBe("/o/o1/vaults");
    expect(vaultsPath("o1", { q: "prod" })).toBe("/o/o1/vaults?q=prod");
    expect(vaultsPath("o1", { cursor: "c2" })).toBe("/o/o1/vaults?cursor=c2");
    // What a person types cannot add a parameter or leave the path.
    const crafted = vaultsPath("o1", { q: "a&cursor=x#/../y", cursor: "c 2" });
    const url = new URL(crafted, "http://x");
    expect(url.pathname).toBe("/o/o1/vaults");
    expect(url.hash).toBe("");
    expect(url.searchParams.get("q")).toBe("a&cursor=x#/../y");
    expect(url.searchParams.getAll("cursor")).toEqual(["c 2"]);
  });

  it("puts the shared items' page, and a shared item's vault search and page, in the query", () => {
    expect(sharedItemsPath("o1")).toBe("/o/o1/settings/shared-items");
    expect(sharedItemsPath("o1", { cursor: null })).toBe(
      "/o/o1/settings/shared-items",
    );
    expect(sharedItemsPath("o1", { cursor: "c2" })).toBe(
      "/o/o1/settings/shared-items?cursor=c2",
    );
    expect(sharedItemPath("o1", "s1")).toBe("/o/o1/settings/shared-items/s1");
    expect(sharedItemPath("o1", "s1", { q: "", cursor: null })).toBe(
      "/o/o1/settings/shared-items/s1",
    );
    expect(sharedItemPath("o1", "s1", { q: "prod", cursor: "c2" })).toBe(
      "/o/o1/settings/shared-items/s1?q=prod&cursor=c2",
    );
    // An id cannot leave the path, and a search cannot add a parameter.
    const url = new URL(
      sharedItemPath("o1", "../../x", { q: "a&cursor=y#/z" }),
      "http://x",
    );
    expect(url.pathname).toBe("/o/o1/settings/shared-items/..%2F..%2Fx");
    expect(url.hash).toBe("");
    expect(url.searchParams.get("q")).toBe("a&cursor=y#/z");
    expect(url.searchParams.get("cursor")).toBeNull();
  });

  it("reads the vault a screen names, and none on any other page", () => {
    expect(screensVaultId("/o/o1/v/v1")).toBe("v1");
    expect(screensVaultId("/o/o1/v/a%2Fb")).toBe("a/b");
    expect(screensVaultId("/o/o1/vaults")).toBeNull();
    expect(screensVaultId("/o/o1/i/v1")).toBeNull();
    expect(screensVaultId("/o/o1/v")).toBeNull();
    expect(screensVaultId("/org/o1/v/v1")).toBeNull();
    expect(screensVaultId("/o/o1/v/%E0%A4%A")).toBeNull();
  });

  it("reads ?tab=, and anything unknown is the first tab", () => {
    expect(vaultTabFrom("people")).toBe("people");
    expect(vaultTabFrom("activity")).toBe("activity");
    expect(vaultTabFrom(null)).toBe("items");
    expect(vaultTabFrom("")).toBe("items");
    expect(vaultTabFrom("settings")).toBe("items");
    // Recently deleted is a dialog now, not a tab: an old link opens Items.
    expect(vaultTabFrom("deleted")).toBe("items");
  });
});

describe("hasWorkspaceContext", () => {
  it("only /w/<id> paths carry a workspace context", () => {
    expect(hasWorkspaceContext("/w/abc")).toBe(true);
    expect(hasWorkspaceContext("/w/abc/agents")).toBe(true);
    expect(hasWorkspaceContext("/")).toBe(false);
    expect(hasWorkspaceContext("/org/o1/settings/global-connections")).toBe(
      false,
    );
    expect(hasWorkspaceContext("/org/o1/workspaces")).toBe(false);
  });
});

describe("withWorkspacePrefix", () => {
  it("prefixes the target with the current workspace scope", () => {
    expect(withWorkspacePrefix("/w/abc/connections", "/agents")).toBe(
      "/w/abc/agents",
    );
    expect(withWorkspacePrefix("/w/abc", "/install")).toBe("/w/abc/install");
  });

  it("never emits a bare dead path outside a workspace scope", () => {
    // Bare workspace paths (/agents, /connections, ...) 404 everywhere on the
    // org-scoped surface: org context degrades to the org's overview.
    expect(
      withWorkspacePrefix("/org/o1/settings/global-connections", "/agents"),
    ).toBe("/o/o1");
    expect(withWorkspacePrefix("/org/o1/settings/team", "/connections")).toBe(
      "/o/o1",
    );
    // No org either (account routes, home): fall back to home.
    expect(withWorkspacePrefix("/account/profile", "/install")).toBe("/");
  });
});

describe("agentPath", () => {
  it("resolves inside the workspace scope and degrades elsewhere", () => {
    expect(agentPath("/w/abc/agents", "a1")).toBe("/w/abc/agents/a1");
    expect(agentPath("/org/o1/settings/global-connections", "a1")).toBe(
      "/o/o1",
    );
  });

  it("percent-encodes the id so a crafted value cannot splice segments", () => {
    expect(agentPath("/w/abc/agents", "../secrets")).toBe(
      "/w/abc/agents/..%2Fsecrets",
    );
  });
});

describe("agentSectionPath", () => {
  it("appends the section under the agent page", () => {
    expect(agentSectionPath("/w/abc/agents", "a1", "settings")).toBe(
      "/w/abc/agents/a1/settings",
    );
    expect(agentSectionPath("/w/abc/activity", "a1", "apps")).toBe(
      "/w/abc/agents/a1/apps",
    );
  });
});

describe("connectionsPath", () => {
  it("uses an explicit basePath verbatim", () => {
    expect(
      connectionsPath(
        {
          pathname: "/org/o1/settings/global-connections",
          basePath: "/org/o1/settings/global-connections",
        },
        "/apps/github",
      ),
    ).toBe("/org/o1/settings/global-connections/apps/github");
  });

  it("derives the workspace connections root from a /p pathname", () => {
    expect(connectionsPath({ pathname: "/w/abc/connections" })).toBe(
      "/w/abc/connections",
    );
    expect(
      connectionsPath({ pathname: "/w/abc/agents/a1" }, "/vaults/onepassword"),
    ).toBe("/w/abc/connections/vaults/onepassword");
  });

  it("sends an org-scope connections link to the vaults list", () => {
    expect(
      connectionsPath({
        pathname: "/org/o1/settings/global-connections/apps/github",
      }),
    ).toBe("/o/o1/vaults");
  });

  it("falls back to home when the pathname carries no scope", () => {
    expect(connectionsPath({ pathname: "/account/profile" })).toBe("/");
  });
});

describe("matchAgentPage", () => {
  it("reads the agent and its section", () => {
    expect(matchAgentPage("/w/abc/agents/a1")).toEqual({
      agentId: "a1",
      section: "",
    });
    expect(matchAgentPage("/w/abc/agents/a1/connections")).toEqual({
      agentId: "a1",
      section: "connections",
    });
    expect(matchAgentPage("/w/abc/agents/a1/")).toEqual({
      agentId: "a1",
      section: "",
    });
  });

  it("is null off the agent page — the agents LIST included", () => {
    expect(matchAgentPage("/w/abc/agents")).toBeNull();
    expect(matchAgentPage("/w/abc/agents/")).toBeNull();
    expect(matchAgentPage("/w/abc/agentsy/a1")).toBeNull();
    expect(matchAgentPage("/org/o1/agents/a1")).toBeNull();
  });
});

describe("isAgentPagePath", () => {
  it("matches the agent page and every section under it", () => {
    expect(isAgentPagePath("/w/abc/agents/a1")).toBe(true);
    expect(isAgentPagePath("/w/abc/agents/a1/connections")).toBe(true);
    expect(isAgentPagePath("/w/abc/agents/a1/settings")).toBe(true);
  });

  it("never matches the agents LIST or non-workspace paths", () => {
    expect(isAgentPagePath("/w/abc/agents")).toBe(false);
    expect(isAgentPagePath("/w/abc/agents/")).toBe(false);
    expect(isAgentPagePath("/w/abc/agentsy/a1")).toBe(false);
    expect(isAgentPagePath("/org/o1/agents/a1")).toBe(false);
  });
});

describe("route builders", () => {
  it("orgHomePath: where 'go to this org' lands (the 3.0 overview)", () => {
    expect(orgHomePath("o1")).toBe("/o/o1");
    // The pathname-derived degrade of withWorkspacePrefix is the same door.
    expect(withWorkspacePrefix("/org/o1/team", "/x")).toBe(orgHomePath("o1"));
  });

  it("workspacePath: the workspace root and every page under it", () => {
    expect(workspacePath("w1")).toBe("/w/w1");
    expect(workspacePath("w1", "agents")).toBe("/w/w1/agents");
    expect(workspacePath("w1", "settings/install")).toBe(
      "/w/w1/settings/install",
    );
  });

  it("agentPagePath: the agent index and a section under it", () => {
    expect(agentPagePath("w1", "a1")).toBe("/w/w1/agents/a1");
    expect(agentPagePath("w1", "a1", "connections")).toBe(
      "/w/w1/agents/a1/connections",
    );
  });

  it("encodes every id so a crafted one cannot splice extra segments", () => {
    expect(screenPath("o/1", "settings/plan")).toBe("/o/o%2F1/settings/plan");
    expect(workspacePath("w/1", "agents")).toBe("/w/w%2F1/agents");
    expect(agentPagePath("w/1", "a/../b", "settings")).toBe(
      "/w/w%2F1/agents/a%2F..%2Fb/settings",
    );
  });
});
