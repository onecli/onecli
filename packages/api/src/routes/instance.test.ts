import { describe, expect, it, vi } from "vitest";

/**
 * `GET /v1/instance` is the browser's runtime source for the edition and for
 * whether this build has its added features (never baked `NEXT_PUBLIC_*`),
 * so its contract
 * (unauthenticated, posture never data, exactly these fields) is pinned here.
 */

await vi.hoisted(async () => {
  const { installTestCapabilities } =
    await import("../testing/build-capabilities");
  installTestCapabilities(false);
});

const { createApiApp } = await import("../app");
const caps = await import("../lib/build-capabilities");
const { testCapabilities } = await import("../testing/build-capabilities");

const app = createApiApp({ getSession: async () => null });

describe("GET /v1/instance/egress (mount + posture)", () => {
  it("is mounted under /v1/instance on the shared app and needs no session", async () => {
    // EGRESS is unset here, so the egress handler's OWN 404 proves the mount
    // (not the router's "Unrecognized request URL") and the no-auth posture
    // (not a 401).
    const res = await app.request("/v1/instance/egress");
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toBe(
      "This deployment does not publish egress addresses.",
    );
  });
});

describe("GET /v1/instance (deployment posture)", () => {
  it("answers unauthenticated — posture, never data", async () => {
    const res = await app.request("/v1/instance");
    expect(res.status).toBe(200);
  });

  it("entitled is false on a self-host build that passed no access checker", async () => {
    // `app` was built with no hooks: the shape of a build without the added
    // features. The build with them is pinned in
    // providers/edition-defaults-wiring.test.ts.
    const body = (await (await app.request("/v1/instance")).json()) as {
      entitled: boolean;
    };
    expect(body.entitled).toBe(false);
  });

  it("carries exactly the posture surface: edition, entitlement, version, origins", async () => {
    const res = await app.request("/v1/instance");
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual([
      "capabilities",
      "edition",
      "entitled",
      "origins",
      "version",
    ]);
    expect(body.edition).toBe("onprem");
    expect(typeof body.entitled).toBe("boolean");
  });

  /** The `capabilities` object, read with the given install state. */
  const capabilitiesWith = async (
    setup: () => void,
  ): Promise<Record<string, unknown>> => {
    const saved = caps.forgetBuildCapabilities();
    try {
      setup();
      const body = (await (await app.request("/v1/instance")).json()) as {
        capabilities: Record<string, unknown>;
      };
      return body.capabilities;
    } finally {
      caps.restoreBuildCapabilities(saved);
    }
  };

  it("capabilities carries exactly three booleans, no data", async () => {
    const body = await capabilitiesWith(() =>
      caps.installBuildCapabilities(testCapabilities(true)),
    );
    expect(Object.keys(body).sort()).toEqual([
      "paidPlans",
      "passwordSignIn",
      "roleChecks",
    ]);
    for (const value of Object.values(body))
      expect(typeof value).toBe("boolean");
  });

  it("the public build's answers: no plans, no role screens, password sign-in", async () => {
    expect(
      await capabilitiesWith(() =>
        caps.installBuildCapabilities(testCapabilities(false)),
      ),
    ).toEqual({
      paidPlans: false,
      roleChecks: false,
      passwordSignIn: true,
    });
  });

  it("the hosted answers: plans, role screens, no password sign-in", async () => {
    expect(
      await capabilitiesWith(() =>
        caps.installBuildCapabilities(testCapabilities(true)),
      ),
    ).toEqual({
      paidPlans: true,
      roleChecks: true,
      passwordSignIn: false,
    });
  });

  it("private code loaded but not installed takes the public answers", async () => {
    expect(await capabilitiesWith(() => caps.notePrivateBuild())).toEqual({
      paidPlans: false,
      roleChecks: false,
      passwordSignIn: true,
    });
  });

  it("exposes the resolved public origins — advertised addresses only", async () => {
    // Hermetic setup deletes every URL var before this file loads, so the
    // resolver answers its localhost defaults here — the same values the
    // layout injects into every page, never an internal address.
    const res = await app.request("/v1/instance");
    const body = (await res.json()) as { origins: Record<string, unknown> };
    expect(body.origins).toEqual({
      external: "http://localhost:10254",
      api: "http://localhost:10256",
      gateway: "http://localhost:10255",
      mode: "ports",
    });
  });
});
