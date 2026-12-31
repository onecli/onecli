import { describe, expect, it } from "vitest";
import {
  isDashboardPath,
  isOnboardingPath,
  onboardingPath,
  isScreensPath,
  accessPath,
  machinePath,
  servicePath,
  sessionPath,
  ORG_PATH_RE,
  screenPath,
  screensOrgId,
  screensVaultId,
  screensVaultPage,
  serviceLink,
  servicePermissionPath,
  sharedServicePath,
  sharedServicesPath,
  approvePath,
  shortVaultPath,
  vaultPath,
  vaultsPath,
  orgHomePath,
} from "./navigation";

describe("serviceLink", () => {
  it("links the vault's own service to its panel over the vault's Services, whoever looks", () => {
    for (const canOpenShared of [true, false])
      expect(
        serviceLink("o1", "v1", { id: "s/1", shared: false }, canOpenShared),
      ).toBe("/o/o1/v/v1/services?open=s%2F1");
  });

  it("links a shared service to the organization's page only for who may open it", () => {
    expect(serviceLink("o1", "v1", { id: "s1", shared: true }, true)).toBe(
      "/o/o1/settings/shared-services/s1",
    );
    // No page in the vault can read it: no link at all, never one that
    // answers Not found.
    expect(
      serviceLink("o1", "v1", { id: "s1", shared: true }, false),
    ).toBeNull();
  });

  it("says where a service's permission is set for a vault", () => {
    expect(servicePermissionPath("o1", "v1", { id: "s1", shared: false })).toBe(
      "/o/o1/v/v1/services?open=s1&panel=permissions",
    );
    // A shared service's level for a vault is set on the vault's Services.
    expect(servicePermissionPath("o1", "v1", { id: "s1", shared: true })).toBe(
      "/o/o1/v/v1/services",
    );
  });
});

describe("isDashboardPath", () => {
  it("is the home page and every short link, org and account URL", () => {
    for (const path of [
      "/",
      "/v/abc",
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
      "/vaults",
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
      "/o//onboarding",
    ]) {
      expect(isOnboardingPath(path)).toBe(false);
    }
  });
});

describe("the short /o form", () => {
  it("names its organization like /org does", () => {
    expect("/o/o1".match(ORG_PATH_RE)?.[1]).toBe("o1");
    expect("/o/o1/v/v1".match(ORG_PATH_RE)?.[1]).toBe("o1");
    expect("/org/o1/team".match(ORG_PATH_RE)?.[1]).toBe("o1");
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
    expect(isScreensPath("/o/o1/v/v1/sessions/sess-1")).toBe(true);
    expect(isScreensPath("/org/o1/team")).toBe(false);
  });

  it("reads the organization a screen names, and none elsewhere", () => {
    expect(screensOrgId("/o/o1")).toBe("o1");
    expect(screensOrgId("/o/o1/v/v1")).toBe("o1");
    expect(screensOrgId("/org/o1/team")).toBeNull();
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

describe("the screens' paths", () => {
  it("spells each screen as the plan's URL table does", () => {
    expect(screenPath("o1")).toBe("/o/o1");
    expect(screenPath("o1", "vaults")).toBe("/o/o1/vaults");
    expect(screenPath("o1", "usage")).toBe("/o/o1/usage");
    expect(screenPath("o1", "settings")).toBe("/o/o1/settings");
    expect(vaultPath("o1", "v1")).toBe("/o/o1/v/v1");
    expect(vaultPath("o1", "v1", "services")).toBe("/o/o1/v/v1/services");
    expect(vaultPath("o1", "v1", "sessions")).toBe("/o/o1/v/v1/sessions");
    expect(vaultPath("o1", "v1", "access")).toBe("/o/o1/v/v1/access");
    expect(accessPath("o1", "v1")).toBe("/o/o1/v/v1/access");
    expect(accessPath("o1", "v1", "machines")).toBe(
      "/o/o1/v/v1/access?tab=machines",
    );
    expect(vaultPath("o1", "v1", "activity")).toBe("/o/o1/v/v1/activity");
    // A service opens in its panel over the vault's Services.
    expect(servicePath("o1", "v1", "svc-1")).toBe(
      "/o/o1/v/v1/services?open=svc-1",
    );
    expect(servicePath("o1", "v1", "svc-1", { tab: "details" })).toBe(
      "/o/o1/v/v1/services?open=svc-1",
    );
    expect(servicePath("o1", "v1", "svc-1", { tab: "permissions" })).toBe(
      "/o/o1/v/v1/services?open=svc-1&panel=permissions",
    );
    expect(servicePath("o1", "v1", "svc-1", { reconnect: true })).toBe(
      "/o/o1/v/v1/services?open=svc-1&reconnect=1",
    );
    expect(sessionPath("o1", "v1", "sess-1")).toBe(
      "/o/o1/v/v1/sessions?open=sess-1",
    );
    expect(machinePath("o1", "v1", "mch-1")).toBe(
      "/o/o1/v/v1/access/machines/mch-1",
    );
    expect(shortVaultPath("v1")).toBe("/v/v1");
    expect(approvePath("v1", "sess-1", "req-1")).toBe(
      "/approve/v1/sess-1?request=req-1",
    );
  });

  it("percent-encodes ids so a crafted value cannot splice segments", () => {
    expect(screenPath("../x", "vaults")).toBe("/o/..%2Fx/vaults");
    expect(vaultPath("o1", "v1?tab=people")).toBe("/o/o1/v/v1%3Ftab%3Dpeople");
    expect(servicePath("o1", "v1", "../../auth/login")).toBe(
      "/o/o1/v/v1/services?open=..%2F..%2Fauth%2Flogin",
    );
    expect(sessionPath("o1", "v/1", "a/b")).toBe(
      "/o/o1/v/v%2F1/sessions?open=a%2Fb",
    );
    expect(machinePath("o1", "v/1", "a/b")).toBe(
      "/o/o1/v/v%2F1/access/machines/a%2Fb",
    );
    expect(shortVaultPath("../auth/login")).toBe("/v/..%2Fauth%2Flogin");
    expect(approvePath("../v", "a/b", "r&request=other")).toBe(
      "/approve/..%2Fv/a%2Fb?request=r%26request%3Dother",
    );
  });

  it("the approve page draws no dashboard: it has its own look while it waits", () => {
    expect(isDashboardPath("/approve/v1/sess-1")).toBe(false);
    expect(isScreensPath("/approve/v1/sess-1")).toBe(false);
  });

  it("puts a vault page's search and place in the query", () => {
    expect(vaultPath("o1", "v1", "services", { cursor: null })).toBe(
      "/o/o1/v/v1/services",
    );
    expect(vaultPath("o1", "v1", "services", { cursor: "c2" })).toBe(
      "/o/o1/v/v1/services?cursor=c2",
    );
    expect(vaultPath("o1", "v1", "sessions", { q: "qa", cursor: "c2" })).toBe(
      "/o/o1/v/v1/sessions?cursor=c2&q=qa",
    );
    expect(vaultPath("o1", "v1", "sessions", { q: "" })).toBe(
      "/o/o1/v/v1/sessions",
    );
    // A cursor cannot add a parameter or leave the path.
    const url = new URL(
      vaultPath("o1", "v1", "services", { cursor: "c&q=x#/x" }),
      "http://x",
    );
    expect(url.pathname).toBe("/o/o1/v/v1/services");
    expect(url.searchParams.get("cursor")).toBe("c&q=x#/x");
    expect(url.searchParams.get("q")).toBeNull();
    expect(url.hash).toBe("");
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

  it("puts the shared services' page, and a shared service's vault search and page, in the query", () => {
    expect(sharedServicesPath("o1")).toBe("/o/o1/settings/shared-services");
    expect(sharedServicesPath("o1", { cursor: null })).toBe(
      "/o/o1/settings/shared-services",
    );
    expect(sharedServicesPath("o1", { cursor: "c2" })).toBe(
      "/o/o1/settings/shared-services?cursor=c2",
    );
    expect(sharedServicePath("o1", "s1")).toBe(
      "/o/o1/settings/shared-services/s1",
    );
    expect(sharedServicePath("o1", "s1", { q: "", cursor: null })).toBe(
      "/o/o1/settings/shared-services/s1",
    );
    expect(sharedServicePath("o1", "s1", { q: "prod", cursor: "c2" })).toBe(
      "/o/o1/settings/shared-services/s1?q=prod&cursor=c2",
    );
    // An id cannot leave the path, and a search cannot add a parameter.
    const url = new URL(
      sharedServicePath("o1", "../../x", { q: "a&cursor=y#/z" }),
      "http://x",
    );
    expect(url.pathname).toBe("/o/o1/settings/shared-services/..%2F..%2Fx");
    expect(url.hash).toBe("");
    expect(url.searchParams.get("q")).toBe("a&cursor=y#/z");
    expect(url.searchParams.get("cursor")).toBeNull();
  });

  it("reads the vault a screen names, and none on any other page", () => {
    expect(screensVaultId("/o/o1/v/v1")).toBe("v1");
    expect(screensVaultId("/o/o1/v/a%2Fb")).toBe("a/b");
    expect(screensVaultId("/o/o1/vaults")).toBeNull();
    expect(screensVaultId("/o/o1/s/v1")).toBeNull();
    expect(screensVaultId("/o/o1/v")).toBeNull();
    expect(screensVaultId("/org/o1/v/v1")).toBeNull();
    expect(screensVaultId("/o/o1/v/%E0%A4%A")).toBeNull();
  });

  it("reads the vault page a screen is on or under, and none off a vault", () => {
    expect(screensVaultPage("/o/o1/v/v1")).toBe("");
    expect(screensVaultPage("/o/o1/v/v1/services")).toBe("services");
    expect(screensVaultPage("/o/o1/v/v1/services/svc-1")).toBe("services");
    expect(screensVaultPage("/o/o1/v/v1/sessions/sess-1")).toBe("sessions");
    expect(screensVaultPage("/o/o1/v/v1/access/machines/mch-1")).toBe("access");
    expect(screensVaultPage("/o/o1/v/v1/activity")).toBe("activity");
    expect(screensVaultPage("/o/o1/vaults")).toBeNull();
    expect(screensVaultPage("/o/o1/usage")).toBeNull();
    expect(screensVaultPage("/v/v1")).toBeNull();
    // A page the vault does not have is no page.
    expect(screensVaultPage("/o/o1/v/v1/people")).toBeNull();
  });
});

describe("route builders", () => {
  it("orgHomePath: where 'go to this org' lands (it forwards to a vault)", () => {
    expect(orgHomePath("o1")).toBe("/o/o1");
  });

  it("encodes every id so a crafted one cannot splice extra segments", () => {
    expect(screenPath("o/1", "settings/plan")).toBe("/o/o%2F1/settings/plan");
  });
});
