import { describe, expect, it } from "vitest";
import {
  appHosts,
  connectionState,
  connectionToService,
  secretKind,
  secretToService,
} from "./service-service";

const NO_PERMS = { service: null, tools: [] };

describe("service mapping", () => {
  it("names an LLM provider's key llm_key, every other secret api_key", () => {
    expect(secretKind("anthropic")).toBe("llm_key");
    expect(secretKind("openai")).toBe("llm_key");
    expect(secretKind("generic")).toBe("api_key");
    // A prototype name is not a provider.
    expect(secretKind("toString")).toBe("api_key");
  });

  it("a secret becomes a service with its host, no value field", () => {
    const service = secretToService(
      {
        id: "s1",
        workspaceId: "v1",
        name: "Anthropic",
        type: "anthropic",
        hostPattern: "api.anthropic.com",
        allowPlainHttp: false,
        createdAt: new Date("2026-01-01T00:00:00Z"),
        rotatedAt: new Date("2026-03-01T00:00:00Z"),
        lastUsedAt: null,
        enabled: true,
        currentVersion: 3,
        deletedAt: null,
      },
      "v1",
      NO_PERMS,
    );
    expect(service).toEqual({
      id: "s1",
      vaultId: "v1",
      kind: "llm_key",
      name: "Anthropic",
      app: "anthropic",
      hosts: ["api.anthropic.com"],
      state: "ready",
      permissionSummary: { service: null, allow: 0, ask: 0, never: 0 },
      allowPlainHttp: false,
      createdAt: new Date("2026-01-01T00:00:00Z"),
      rotatedAt: new Date("2026-03-01T00:00:00Z"),
      lastUsedAt: null,
      enabled: true,
      version: 3,
      deletedAt: null,
    });
  });

  it("a plain API key has no service", () => {
    const service = secretToService(
      {
        id: "s2",
        workspaceId: "v1",
        name: "Stripe",
        type: "generic",
        hostPattern: "api.stripe.com",
        allowPlainHttp: true,
        createdAt: new Date(),
        rotatedAt: new Date(),
        lastUsedAt: new Date(),
        enabled: false,
        currentVersion: 1,
        deletedAt: null,
      },
      "v1",
      NO_PERMS,
    );
    expect(service.kind).toBe("api_key");
    expect(service.app).toBeNull();
    expect(service.allowPlainHttp).toBe(true);
    expect(service.enabled).toBe(false);
  });

  it("a connection is an app named by its label, else the app's name", () => {
    const row = {
      id: "c1",
      workspaceId: "v1",
      provider: "github",
      label: null,
      status: "connected",
      reauthRequiredAt: null,
      allowPlainHttp: false,
      connectedAt: new Date("2026-02-01T00:00:00Z"),
      rotatedAt: new Date("2026-02-05T00:00:00Z"),
      lastUsedAt: new Date("2026-02-06T00:00:00Z"),
      enabled: true,
      deletedAt: null,
    };
    const service = connectionToService(row, "v1", NO_PERMS);
    expect(service.kind).toBe("app");
    expect(service.app).toBe("github");
    expect(service.name).toBe("GitHub");
    expect(service.hosts).toContain("api.github.com");
    expect(service.createdAt).toEqual(row.connectedAt);
    expect(service.rotatedAt).toEqual(row.rotatedAt);
    expect(service.lastUsedAt).toEqual(row.lastUsedAt);
    expect(
      connectionToService({ ...row, label: "octo" }, "v1", NO_PERMS).name,
    ).toBe("octo");
  });

  it("reads a connection's state from its status and sign-in", () => {
    expect(
      connectionState({ status: "connected", reauthRequiredAt: null }),
    ).toBe("ready");
    expect(
      connectionState({ status: "connected", reauthRequiredAt: new Date() }),
    ).toBe("reauth_required");
    expect(
      connectionState({ status: "disconnected", reauthRequiredAt: null }),
    ).toBe("disconnected");
  });

  it("an app's hosts are sorted and unique", () => {
    const hosts = appHosts("github");
    expect(hosts).toEqual([...new Set(hosts)].sort());
    expect(appHosts("no-such-app")).toEqual([]);
  });
});
