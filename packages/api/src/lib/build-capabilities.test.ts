import { afterEach, describe, expect, it, vi } from "vitest";

// The answers shared code reads, and which one wins: installed, else the
// strict set once private code is loaded, else the public build's. Each test
// takes a fresh store: the store is per process (on `globalThis`), so it is
// cleared around every test.

let saved: ReturnType<
  typeof import("./build-capabilities").forgetBuildCapabilities
> | null = null;

const load = async () => {
  vi.resetModules();
  const caps = await import("./build-capabilities");
  const before = caps.forgetBuildCapabilities();
  saved ??= before;
  return caps;
};

afterEach(async () => {
  // The store is per process: put back what the test setup installed.
  if (saved)
    (await import("./build-capabilities")).restoreBuildCapabilities(saved);
  saved = null;
  vi.resetModules();
});

describe("build capabilities", () => {
  it("nothing installed, no private code: the public build's answers", async () => {
    const caps = await load();
    for (const name of Object.keys(caps.PUBLIC_CAPABILITIES) as Array<
      keyof typeof caps.PUBLIC_CAPABILITIES
    >) {
      expect(caps.buildCapability(name), name).toBe(
        caps.PUBLIC_CAPABILITIES[name],
      );
    }
    expect(caps.buildCapabilitiesInstalled()).toBe(false);
  });

  it("private code loaded, nothing installed: the strict answers", async () => {
    const caps = await load();
    caps.notePrivateBuild();
    expect(caps.buildCapability("strictOAuthStateSecret")).toBe(true);
    expect(caps.buildCapability("localSignIn")).toBe(false);
    expect(caps.buildCapability("pinnedSelfOrigin")).toBe(true);
    expect(caps.buildCapability("pinnedDashboardOrigin")).toBe(true);
    expect(caps.buildCapability("caFromHomeDir")).toBe(false);
    expect(caps.buildCapability("slotsTakeBuildDefaults")).toBe(true);
    expect(caps.buildCapability("agentApiSkipsGateway")).toBe(false);
  });

  it("an install wins over both, and is read live", async () => {
    const caps = await load();
    caps.notePrivateBuild();
    let pinned = false;
    caps.installBuildCapabilities({
      ...caps.PUBLIC_CAPABILITIES,
      get pinnedSelfOrigin() {
        return pinned;
      },
    });
    expect(caps.buildCapability("pinnedSelfOrigin")).toBe(false);
    pinned = true;
    expect(caps.buildCapability("pinnedSelfOrigin")).toBe(true);
    expect(caps.buildCapabilitiesInstalled()).toBe(true);
  });

  it("the strict set differs from the public one only on the safer side", async () => {
    const caps = await load();
    const changed = (
      Object.keys(caps.PUBLIC_CAPABILITIES) as Array<
        keyof typeof caps.PUBLIC_CAPABILITIES
      >
    ).filter(
      (name) =>
        caps.STRICT_CAPABILITIES[name] !== caps.PUBLIC_CAPABILITIES[name],
    );
    expect(changed.sort()).toEqual(
      [
        "agentApiSkipsGateway",
        "caFromHomeDir",
        "defaultWorkspaceFallback",
        "localSignIn",
        "pinnedDashboardOrigin",
        "pinnedSelfOrigin",
        "slotsTakeBuildDefaults",
        "strictOAuthStateSecret",
      ].sort(),
    );
  });
});
