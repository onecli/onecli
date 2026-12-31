import { describe, expect, it } from "vitest";
import type { App } from "@/lib/api/v2-apps";
import type { Service } from "@/lib/api/v2-services";
import { aService, aSummary } from "@/lib/screens/services/service-fixtures";
import { SERVICE_NEVER_NOTE } from "@/lib/screens/services/service-words";
import type { PickableService } from "@/lib/screens/sessions/session-service-words";
import { aVault } from "@/lib/screens/vaults/vault-fixtures";
import { linkConnectStep, type LinkConnectReads } from "./link-connect-step";

const gmail = {
  id: "gmail",
  name: "Gmail",
  description: "Mail.",
  icon: "/icons/gmail.svg",
  darkIcon: null,
  connection: "oauth",
  database: false,
  setup: "ready",
  available: true,
} satisfies App;
const vault = aVault({ name: "Home" });
const svc = (over: Partial<Service>): Service =>
  aService({ kind: "app", app: null, ...over });
const sharedApp = (over: Partial<PickableService> = {}): PickableService => ({
  id: "sh1",
  kind: "app",
  app: "gmail",
  name: "Gmail",
  state: "ready",
  permissionSummary: aSummary(),
  shared: { usable: true },
  ...over,
});

const reads = (over: Partial<LinkConnectReads> = {}): LinkConnectReads => ({
  vault,
  app: gmail,
  another: false,
  services: [],
  shared: [],
  failed: false,
  appsLoaded: true,
  ...over,
});

describe("a link's app connect", () => {
  it("goes on to the connect when the app is not in the vault", () => {
    expect(
      linkConnectStep(reads({ services: [svc({ app: "slack" })] })),
    ).toEqual({ kind: "connect", app: gmail, vault });
  });

  it("ends on the done screen when the app is already there and works", () => {
    expect(
      linkConnectStep(
        reads({
          services: [
            svc({ id: "s0", app: "gmail", state: "reauth_required" }),
            svc({
              id: "s1",
              app: "gmail",
              state: "ready",
              name: "ada@example.com",
            }),
          ],
        }),
      ),
    ).toEqual({
      kind: "already",
      app: gmail,
      vault,
      services: [{ id: "s1", account: "ada@example.com", nothing: null }],
    });
  });

  it("goes straight to the sign-in for one more account, whatever is there", () => {
    for (const state of ["ready", "reauth_required"] as const)
      expect(
        linkConnectStep(
          reads({ another: true, services: [svc({ app: "gmail", state })] }),
        ),
      ).toEqual({ kind: "connect", app: gmail, vault });
    // Not past the organization's own limit.
    expect(
      linkConnectStep(
        reads({ another: true, app: { ...gmail, available: false } }),
      ).kind,
    ).toBe("refused");
  });

  it("names every account that works, and none that does not", () => {
    expect(
      linkConnectStep(
        reads({
          services: [
            svc({
              id: "s1",
              app: "gmail",
              state: "ready",
              name: "ada@example.com",
            }),
            svc({ id: "s2", app: "gmail", state: "ready", enabled: false }),
            svc({ id: "s3", app: "slack", state: "ready" }),
          ],
          shared: [
            sharedApp({ id: "sh1" }),
            sharedApp({ id: "sh2", shared: { usable: false } }),
          ],
        }),
      ),
    ).toEqual({
      kind: "already",
      app: gmail,
      vault,
      // The shared one is named after its app, so it has no account to say.
      services: [
        { id: "s1", account: "ada@example.com", nothing: null },
        { id: "sh1", account: null, nothing: null },
      ],
    });
  });

  it("says of an account at Never that a session gets nothing from it", () => {
    expect(
      linkConnectStep(
        reads({
          services: [
            svc({
              id: "s1",
              app: "gmail",
              state: "ready",
              permissionSummary: aSummary({ service: "never" }),
            }),
          ],
        }),
      ),
    ).toMatchObject({
      kind: "already",
      services: [{ id: "s1", nothing: SERVICE_NEVER_NOTE }],
    });
  });

  it.each(["reauth_required", "disconnected"] as const)(
    "signs a %s account in again, not a second one",
    (state) => {
      expect(
        linkConnectStep(
          reads({
            app: { ...gmail, available: false },
            services: [svc({ id: "s1", app: "gmail", state })],
          }),
        ),
      ).toEqual({
        kind: "reconnect",
        app: { ...gmail, available: false },
        vault,
        serviceId: "s1",
      });
    },
  );

  it("a turned off account is turned on, not connected again", () => {
    expect(
      linkConnectStep(
        reads({
          services: [
            svc({ id: "s1", app: "gmail", state: "ready", enabled: false }),
          ],
        }),
      ),
    ).toEqual({ kind: "off", app: gmail, vault, serviceId: "s1" });
  });

  it("an account the organization shares with the vault is already there", () => {
    expect(linkConnectStep(reads({ shared: [sharedApp()] })).kind).toBe(
      "already",
    );
    // One the vault's sessions cannot be given now does not count.
    expect(
      linkConnectStep(
        reads({ shared: [sharedApp({ shared: { usable: false } })] }),
      ).kind,
    ).toBe("connect");
  });

  // The API still marks it usable (it is on and connected), but its
  // sign-in has run out until the organization signs it in again.
  it("a shared account that must sign in again is not there: the vault connects its own", () => {
    expect(
      linkConnectStep(
        reads({ shared: [sharedApp({ state: "reauth_required" })] }),
      ),
    ).toEqual({ kind: "connect", app: gmail, vault });
  });

  it("a key named like the app is not the app", () => {
    expect(
      linkConnectStep(
        reads({
          services: [svc({ kind: "api_key", app: "gmail", state: "ready" })],
        }),
      ).kind,
    ).toBe("connect");
  });

  it("an app the organization keeps out of the vault: one line", () => {
    expect(
      linkConnectStep(reads({ app: { ...gmail, available: false } })).kind,
    ).toBe("refused");
  });

  it("an id the catalogue does not hold, and a failed read, are not found", () => {
    expect(linkConnectStep(reads({ app: null })).kind).toBe("not_found");
    expect(linkConnectStep(reads({ failed: true })).kind).toBe("not_found");
  });

  it("waits for every read", () => {
    expect(linkConnectStep(reads({ app: null, appsLoaded: false })).kind).toBe(
      "wait",
    );
    expect(linkConnectStep(reads({ services: undefined })).kind).toBe("wait");
    expect(linkConnectStep(reads({ vault: undefined })).kind).toBe("wait");
    expect(linkConnectStep(reads({ shared: undefined })).kind).toBe("wait");
  });
});
