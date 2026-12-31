import { describe, expect, it } from "vitest";
import { getAppPermissionDefinitions } from "../apps/app-permissions";
import { hostMatches } from "../lib/path-match";
import {
  appCheckCall,
  appHosts,
  connectionState,
  connectionToService,
  secretKind,
  secretToService,
} from "./service-service";

const NO_PERMS = {
  service: null,
  otherReads: null,
  otherWrites: null,
  otherSplit: false,
  tools: [],
  notGranted: [],
  ungranted: [],
  grantSetAtApp: false,
};

/** A key row as `secretSelect` reads it: a pasted value unless overridden. */
const keyRow = (
  extra: Partial<Parameters<typeof secretToService>[0]> = {},
): Parameters<typeof secretToService>[0] => ({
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
  valueSource: "inline",
  sourceRef: null,
  opRef: null,
  metadata: { authMode: "api-key" },
  ...extra,
});

describe("service mapping", () => {
  it("names an LLM provider's key llm_key, every other secret api_key", () => {
    expect(secretKind("anthropic")).toBe("llm_key");
    expect(secretKind("openai")).toBe("llm_key");
    expect(secretKind("generic")).toBe("api_key");
    // A prototype name is not a provider.
    expect(secretKind("toString")).toBe("api_key");
  });

  it("a secret becomes a service with its host, no value field", () => {
    const service = secretToService(keyRow(), "v1", NO_PERMS);
    expect(service).toEqual({
      id: "s1",
      vaultId: "v1",
      kind: "llm_key",
      name: "Anthropic",
      app: "anthropic",
      hosts: ["api.anthropic.com"],
      state: "ready",
      permissionSummary: {
        service: null,
        otherReads: null,
        otherWrites: null,
        exhaustive: false,
        allow: 0,
        ask: 0,
        never: 0,
        read: { allow: 0, ask: 0, never: 0 },
        write: { allow: 0, ask: 0, never: 0 },
        ungranted: [],
        missingPermissions: false,
      },
      allowPlainHttp: false,
      createdAt: new Date("2026-01-01T00:00:00Z"),
      rotatedAt: new Date("2026-03-01T00:00:00Z"),
      lastUsedAt: null,
      enabled: true,
      version: 3,
      deletedAt: null,
      source: null,
      keyPermissions: null,
    });
  });

  it("a key read from a source answers where, with the names it was picked by", () => {
    const service = secretToService(
      keyRow({
        valueSource: "bitwarden",
        sourceRef: "bw://0f8c2a1e-6b1d-4a6e-9f3c-1d2e3f4a5b6c",
        metadata: { authMode: "api-key", sourceLabel: ["Stripe", "password"] },
      }),
      "v1",
      NO_PERMS,
    );
    expect(service.source).toEqual({
      provider: "bitwarden",
      ref: "bw://0f8c2a1e-6b1d-4a6e-9f3c-1d2e3f4a5b6c",
      label: ["Stripe", "password"],
    });
  });

  it("a 1Password key made before source_ref answers its onepassword_ref and opDisplay", () => {
    const service = secretToService(
      keyRow({
        valueSource: "onepassword",
        opRef: "op://Eng/OpenAI/credential",
        metadata: {
          opDisplay: { vault: "Eng", item: "OpenAI", field: "credential" },
        },
      }),
      "v1",
      NO_PERMS,
    );
    expect(service.source).toEqual({
      provider: "onepassword",
      ref: "op://Eng/OpenAI/credential",
      label: ["Eng", "OpenAI", "credential"],
    });
  });

  it("a plain API key has no service", () => {
    const service = secretToService(
      keyRow({
        id: "s2",
        name: "Stripe",
        type: "generic",
        hostPattern: "api.stripe.com",
        allowPlainHttp: true,
        lastUsedAt: new Date(),
        enabled: false,
        currentVersion: 1,
        metadata: null,
      }),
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
      scopes: [],
      metadata: null,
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
    // Only a database's tools are every request it can make.
    expect(service.permissionSummary.exhaustive).toBe(false);
    expect(
      connectionToService({ ...row, provider: "postgres" }, "v1", NO_PERMS)
        .permissionSummary.exhaustive,
    ).toBe(true);
    // Signed in to: its permissions are given there, not at a page.
    expect(service.keyPermissions).toBeNull();
  });

  it("an app given a key says where its permissions are set, and nothing else of its metadata", () => {
    const service = connectionToService(
      {
        id: "c2",
        workspaceId: "v1",
        provider: "aws",
        label: "Deploy bot",
        status: "connected",
        reauthRequiredAt: null,
        allowPlainHttp: false,
        connectedAt: new Date("2026-02-01T00:00:00Z"),
        rotatedAt: new Date("2026-02-05T00:00:00Z"),
        lastUsedAt: null,
        enabled: true,
        deletedAt: null,
        scopes: [],
        metadata: {
          keyId: "AKIA...MPLE",
          iamUser: "dana",
          accountId: "123456789012",
        },
      },
      "v1",
      NO_PERMS,
    );
    expect(service.keyPermissions).toEqual({
      page: "https://console.aws.amazon.com/iam/home#/users/details/dana?section=permissions",
      linkText: null,
      change: null,
    });
    expect(service).not.toHaveProperty("metadata");
    expect(JSON.stringify(service)).not.toMatch(/123456789012|MPLE/);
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

describe("appCheckCall", () => {
  it("asks about a plain host of the app first", () => {
    expect(appCheckCall("gmail")?.url).toMatch(
      /^https:\/\/gmail\.googleapis\.com\//,
    );
    expect(appCheckCall("no-such-app")).toBeNull();
  });

  it("gives an app whose every host has a `*` a host its pattern matches", () => {
    const host = new URL(appCheckCall("sentry")?.url ?? "").hostname;
    expect(host).not.toContain("*");
    expect(hostMatches(host, "*.sentry.io")).toBe(true);
  });

  // Every app of the catalogue can be asked about by name: its call lands
  // on a real host one of its own tools answers on.
  it.each(getAppPermissionDefinitions().map((def) => def.provider))(
    "has a call for %s on one of its own hosts",
    (provider) => {
      const url = new URL(appCheckCall(provider)?.url ?? "https://none/");
      const patterns = appHosts(provider);
      expect(url.hostname).not.toContain("*");
      expect(patterns.some((p) => hostMatches(url.hostname, p))).toBe(true);
    },
  );
});
