import { describe, expect, it, vi } from "vitest";
import { logger } from "../lib/logger";
import {
  describeExchangeFailure,
  resolveConnectCredentials,
} from "./connect-credentials";
import { ClientCredentialsExchangeError } from "./oauth/client-credentials";
import type { AppDefinition, KeyGrant } from "./types";

// The caller's organization, which server-owned fields resolve against.
const ORG = "org-1";

// The org's stored external ID, keyed by org so a test can prove the value
// follows the CALLER'S org rather than anything in the request.
const orgExternalIds: Record<string, string> = {
  "org-1": "onecli-org-1-external-id",
  "org-2": "onecli-org-2-external-id",
};

vi.mock("../services/aws-external-id-service", () => ({
  ensureOrgAwsExternalId: async (organizationId: string) =>
    orgExternalIds[organizationId] ?? "",
}));

vi.mock("../lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// Minimal typed app fixtures — the helper only reads connectionMethod /
// additionalMethods, but the full shape keeps the fixtures honest.
const apiKeyApp: AppDefinition = {
  id: "keyapp",
  name: "Key App",
  icon: "/icons/keyapp.svg",
  description: "API-key test app",
  connectionMethod: {
    type: "api_key",
    fields: [
      { name: "apiKey", label: "API Key", placeholder: "key" },
      {
        name: "region",
        label: "Region",
        placeholder: "us",
        optional: true,
      },
    ],
  },
};

const oauthApp: AppDefinition = {
  id: "oauthapp",
  name: "OAuth App",
  icon: "/icons/oauthapp.svg",
  description: "OAuth test app",
  connectionMethod: {
    type: "oauth",
    buildAuthUrl: () => "https://provider.example/auth",
    exchangeCode: async () => ({ credentials: {}, scopes: [] }),
  },
  additionalMethods: [
    {
      type: "api_key",
      fields: [{ name: "token", label: "Token", placeholder: "tok" }],
    },
  ],
};

describe("resolveConnectCredentials", () => {
  it("builds api_key credentials with the primary field as access_token", async () => {
    const result = await resolveConnectCredentials(
      "keyapp",
      apiKeyApp,
      {
        fields: { apiKey: "sk-123" },
      },
      ORG,
    );
    expect(result).toMatchObject({
      ok: true,
      credentials: { access_token: "sk-123", apiKey: "sk-123" },
      // No account named: the key takes its app's name, never "API Key".
      metadata: { name: "Key App" },
    });
  });

  describe("a key whose provider can be asked what it may do", () => {
    const grantOf = (read: KeyGrant["read"]): KeyGrant => ({
      permissions: [],
      checked: "keyapp:checked",
      read,
      toolScopes: {},
      page: null,
    });
    const asks = (read: KeyGrant["read"]): AppDefinition => ({
      ...apiKeyApp,
      connectionMethod: {
        type: "api_key",
        fields: [{ name: "apiKey", label: "API Key", placeholder: "key" }],
        grant: grantOf(read),
      },
    });
    const connect = (app: AppDefinition) =>
      resolveConnectCredentials(
        "keyapp",
        app,
        { fields: { apiKey: " sk-123 " } },
        ORG,
      );

    it("keeps the provider's answer as the connection's grant", async () => {
      const seen: Record<string, unknown>[] = [];
      const result = await connect(
        asks(async (credentials) => {
          seen.push(credentials);
          return ["keyapp:checked", "keyapp:send"];
        }),
      );
      expect(result).toMatchObject({
        ok: true,
        scopes: ["keyapp:checked", "keyapp:send"],
      });
      // Asked with what is stored: the key as it will be sent.
      expect(seen).toEqual([{ access_token: "sk-123", apiKey: " sk-123 " }]);
    });

    // An empty grant says nothing. Left out, a reconnect would keep the
    // grant of the key this one replaces.
    it("stores an empty grant when the provider does not say", async () => {
      expect(await connect(asks(async () => null))).toMatchObject({
        ok: true,
        scopes: [],
      });
    });

    it("connects all the same when the question fails", async () => {
      const result = await connect(
        asks(async () => {
          throw new Error("sk-123 was refused");
        }),
      );
      expect(result).toMatchObject({ ok: true, scopes: [] });
    });

    // PagerDuty and Resend: the call that names the key says what it may
    // do, so the provider is asked once.
    describe("an app that answers both in one call", () => {
      const both = (
        resolveConnect: () => Promise<{
          metadata: Record<string, unknown> | null;
          grant: string[] | null;
        }>,
        read = vi.fn(),
        resolveMetadata = vi.fn(),
      ): AppDefinition => ({
        ...apiKeyApp,
        connectionMethod: {
          type: "api_key",
          fields: [{ name: "apiKey", label: "API Key", placeholder: "key" }],
          resolveConnect,
          resolveMetadata,
          grant: grantOf(read),
        },
      });

      it("keeps its name and its grant, and asks nothing more", async () => {
        const read = vi.fn();
        const resolveMetadata = vi.fn();
        const result = await connect(
          both(
            async () => ({
              metadata: { name: "Dana Cohen" },
              grant: ["keyapp:checked"],
            }),
            read,
            resolveMetadata,
          ),
        );
        expect(result).toMatchObject({
          ok: true,
          scopes: ["keyapp:checked"],
          metadata: { name: "Dana Cohen" },
        });
        expect(read).not.toHaveBeenCalled();
        expect(resolveMetadata).not.toHaveBeenCalled();
      });

      it("stores an empty grant when the call does not say", async () => {
        const result = await connect(
          both(async () => ({ metadata: null, grant: null })),
        );
        expect(result).toMatchObject({ ok: true, scopes: [] });
      });

      it("refuses the key when the call does", async () => {
        const result = await connect(
          both(async () => {
            throw new Error("The app rejected this key.");
          }),
        );
        expect(result).toEqual({
          ok: false,
          error: "The app rejected this key.",
          failure: { stage: "verify", code: "credential_rejected" },
        });
      });
    });

    // Empty, not left out: a grant left as it was could be a sign-in's the
    // key form sits beside, and hide a tool this key can use.
    it("stores an empty grant for an app that has no such question", async () => {
      const result = await connect(apiKeyApp);
      expect(result.ok && result.scopes).toEqual([]);
    });

    it("stores an empty grant when the question throws as it begins", async () => {
      const result = await connect(
        asks(() => {
          throw new Error("boom sk-123");
        }),
      );
      expect(result.ok && result.scopes).toEqual([]);
    });
  });

  // Regression: the required-field check tests `.trim()`, so a key pasted with
  // a trailing newline PASSES validation. Storing it verbatim then injects
  // `Bearer <key>\n` upstream, which providers reject (Stripe answers 401) —
  // a connection that looks connected but can never work.
  it("trims surrounding whitespace off the stored access_token", async () => {
    const result = await resolveConnectCredentials(
      "keyapp",
      apiKeyApp,
      {
        fields: { apiKey: "  sk-123\n" },
      },
      ORG,
    );
    expect(result).toMatchObject({
      ok: true,
      credentials: { access_token: "sk-123" },
    });
  });

  it("rejects a missing required field with the field label", async () => {
    const result = await resolveConnectCredentials(
      "keyapp",
      apiKeyApp,
      {
        fields: { apiKey: "   " },
      },
      ORG,
    );
    expect(result).toEqual({ ok: false, error: "API Key is required" });
  });

  it("skips optional fields during validation", async () => {
    const result = await resolveConnectCredentials(
      "keyapp",
      apiKeyApp,
      {
        fields: { apiKey: "sk-123" },
      },
      ORG,
    );
    expect(result.ok).toBe(true);
  });

  it("rejects the primary oauth method for direct connect", async () => {
    const result = await resolveConnectCredentials(
      "oauthapp",
      oauthApp,
      {
        fields: { token: "t" },
      },
      ORG,
    );
    expect(result).toEqual({
      ok: false,
      error: 'Provider "oauthapp" uses OAuth flow, not direct credentials',
    });
  });

  it("selects an additional method via body.method", async () => {
    const result = await resolveConnectCredentials(
      "oauthapp",
      oauthApp,
      {
        fields: { token: "t-1" },
        method: "api_key",
      },
      ORG,
    );
    expect(result).toMatchObject({
      ok: true,
      credentials: { access_token: "t-1", token: "t-1" },
    });
  });

  it("rejects an explicit but unknown method instead of falling back", async () => {
    const result = await resolveConnectCredentials(
      "oauthapp",
      oauthApp,
      {
        fields: { token: "t" },
        method: "carrier_pigeon",
      },
      ORG,
    );
    expect(result).toEqual({
      ok: false,
      error: 'Provider "oauthapp" has no "carrier_pigeon" connection method',
    });
  });

  it("rejects a body without fields", async () => {
    const result = await resolveConnectCredentials(
      "keyapp",
      apiKeyApp,
      null,
      ORG,
    );
    expect(result).toEqual({
      ok: false,
      error: "Missing fields in request body",
    });
  });

  it("maps resolveMetadata failures to the thrown message", async () => {
    vi.mocked(logger.warn).mockClear();
    const failingApp: AppDefinition = {
      ...apiKeyApp,
      id: "failing",
      connectionMethod: {
        type: "api_key",
        fields: [{ name: "apiKey", label: "API Key", placeholder: "key" }],
        resolveMetadata: async () => {
          // Echoes the key, as a provider's own message or JSON.parse can.
          throw new Error("Invalid API key sk-echoed-secret");
        },
      },
    };
    const result = await resolveConnectCredentials(
      "failing",
      failingApp,
      {
        fields: { apiKey: "sk-echoed-secret" },
      },
      ORG,
    );
    expect(result).toEqual({
      ok: false,
      error: "Invalid API key sk-echoed-secret",
      failure: { stage: "verify", code: "credential_rejected" },
    });
    // Logged like a rejected exchange: the app and the error's name only.
    expect(logger.warn).toHaveBeenCalledWith(
      { appId: "failing", errorName: "Error" },
      "Credential validation rejected on connect",
    );
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain(
      "sk-echoed-secret",
    );
  });

  // A key whose provider answers with no account (a narrow key, an
  // outage) keeps what the provider did say and is named after its app.
  it("names a key after its app when the provider names no account", async () => {
    const regionOnly: AppDefinition = {
      ...apiKeyApp,
      connectionMethod: {
        type: "api_key",
        fields: [{ name: "apiKey", label: "API Key", placeholder: "key" }],
        resolveMetadata: async () => ({ tags: ["EU"] }),
      },
    };
    const result = await resolveConnectCredentials(
      "keyapp",
      regionOnly,
      { fields: { apiKey: "sk-1" } },
      ORG,
    );
    expect(result).toMatchObject({
      ok: true,
      metadata: { tags: ["EU"], name: "Key App" },
    });
  });

  it("keeps the account a provider names", async () => {
    const named: AppDefinition = {
      ...apiKeyApp,
      connectionMethod: {
        type: "api_key",
        fields: [{ name: "apiKey", label: "API Key", placeholder: "key" }],
        resolveMetadata: async () => ({ email: "ada@acme.io" }),
      },
    };
    const result = await resolveConnectCredentials(
      "keyapp",
      named,
      { fields: { apiKey: "sk-1" } },
      ORG,
    );
    expect(result).toMatchObject({ ok: true });
    // With the form that made it: an app can offer one beside its sign-in.
    expect(result.ok && result.metadata).toEqual({
      email: "ada@acme.io",
      connectedWith: "api_key",
    });
  });

  it("validates credentials_import group fields by privateKey presence", async () => {
    const importApp: AppDefinition = {
      ...apiKeyApp,
      id: "importer",
      connectionMethod: {
        type: "credentials_import",
        fields: [
          {
            name: "privateKey",
            label: "Private Key",
            placeholder: "-----BEGIN",
            group: "service_account",
          },
          {
            name: "refreshToken",
            label: "Refresh Token",
            placeholder: "rt",
            group: "authorized_user",
          },
        ],
        exchangeCredentials: async (fields) => ({
          credentials: { imported: fields.privateKey ?? fields.refreshToken },
          scopes: [],
        }),
      },
    };

    // No privateKey → the authorized_user group is required.
    const missing = await resolveConnectCredentials(
      "importer",
      importApp,
      {
        fields: { other: "x" },
      },
      ORG,
    );
    expect(missing).toEqual({
      ok: false,
      error: "Refresh Token is required",
    });

    // privateKey present → service_account group validates and exchanges.
    const ok = await resolveConnectCredentials(
      "importer",
      importApp,
      {
        fields: { privateKey: "pk-1" },
      },
      ORG,
    );
    expect(ok).toMatchObject({
      ok: true,
      credentials: { imported: "pk-1" },
    });
  });

  it("returns a provider's credential rejection as an error, not a throw", async () => {
    // A wrong client secret is the user's mistake: it must reach the connect
    // form as a message (400), never escape as an unhandled 500.
    vi.mocked(logger.warn).mockClear();
    const rejecting: AppDefinition = {
      ...apiKeyApp,
      id: "rejecting",
      connectionMethod: {
        type: "credentials_import",
        fields: [{ name: "clientId", label: "Client ID", placeholder: "id" }],
        exchangeCredentials: async () => {
          throw new Error("Provider rejected these credentials");
        },
      },
    };
    await expect(
      resolveConnectCredentials(
        "rejecting",
        rejecting,
        { fields: { clientId: "x" } },
        ORG,
      ),
    ).resolves.toEqual({
      ok: false,
      error: "Provider rejected these credentials",
      failure: { stage: "verify", code: "credential_rejected" },
    });
    expect(logger.warn).toHaveBeenCalledWith(
      { appId: "rejecting", errorName: "Error" },
      "Credential exchange rejected on connect",
    );
  });

  it.each([
    ["no answer", new TypeError("fetch failed"), "no_answer"],
    ["a timeout", new DOMException("too slow", "TimeoutError"), "no_answer"],
    [
      "the provider's own error",
      new Error("Could not connect", {
        cause: new ClientCredentialsExchangeError(503, "busy"),
      }),
      "no_answer",
    ],
    [
      "a refusal",
      new ClientCredentialsExchangeError(401, "wrong secret"),
      "credential_rejected",
    ],
  ])("tells %s apart in the failure it names", async (_name, thrown, code) => {
    const app: AppDefinition = {
      ...apiKeyApp,
      connectionMethod: {
        type: "credentials_import",
        fields: [{ name: "clientId", label: "Client ID", placeholder: "id" }],
        exchangeCredentials: async () => {
          throw thrown;
        },
      },
    };
    expect(
      await resolveConnectCredentials(
        "app",
        app,
        { fields: { clientId: "x" } },
        ORG,
      ),
    ).toMatchObject({ ok: false, failure: { stage: "verify", code } });
  });

  // ── Server-owned fields ────────────────────────────────────────────────
  // The reason `serverFields` exists: AWS's external ID defeats the
  // confused-deputy problem only while the CUSTOMER cannot choose it.

  const serverFieldApp: AppDefinition = {
    ...apiKeyApp,
    id: "awsish",
    connectionMethod: {
      type: "credentials_import",
      fields: [{ name: "roleArn", label: "Role ARN", placeholder: "arn:" }],
      exchangeCredentials: async (fields) => ({
        credentials: {
          roleArn: fields.roleArn,
          externalId: fields.externalId,
        },
        scopes: [],
      }),
      serverFields: [{ name: "externalId", source: "orgAwsExternalId" }],
    },
  };

  it("fills a server field from the caller's organization", async () => {
    const result = await resolveConnectCredentials(
      "awsish",
      serverFieldApp,
      { fields: { roleArn: "arn:aws:iam::123456789012:role/R" } },
      ORG,
    );
    expect(result).toMatchObject({
      ok: true,
      credentials: { externalId: "onecli-org-1-external-id" },
    });
  });

  it("DISCARDS a client-submitted value for a server field", async () => {
    // The confused-deputy attempt: a caller in org-1 posting org-2's external
    // id (or any string) must not have it reach the credentials.
    const result = await resolveConnectCredentials(
      "awsish",
      serverFieldApp,
      {
        fields: {
          roleArn: "arn:aws:iam::123456789012:role/R",
          externalId: "onecli-org-2-external-id",
        },
      },
      ORG,
    );
    expect(result).toMatchObject({
      ok: true,
      credentials: { externalId: "onecli-org-1-external-id" },
    });
    if (result.ok) {
      expect(result.fields.externalId).toBe("onecli-org-1-external-id");
    }
  });

  it("resolves the server field per caller org, not globally", async () => {
    const result = await resolveConnectCredentials(
      "awsish",
      serverFieldApp,
      { fields: { roleArn: "arn:aws:iam::123456789012:role/R" } },
      "org-2",
    );
    expect(result).toMatchObject({
      ok: true,
      credentials: { externalId: "onecli-org-2-external-id" },
    });
  });

  it("fails closed when the server field cannot be resolved", async () => {
    // An org with no resolvable external id yields "". The app's own guard
    // must refuse rather than assume the role with an empty ExternalId, which
    // would silently drop the confused-deputy protection.
    const result = await resolveConnectCredentials(
      "awsish",
      {
        ...serverFieldApp,
        connectionMethod: {
          ...serverFieldApp.connectionMethod,
          type: "credentials_import",
          fields: [{ name: "roleArn", label: "Role ARN", placeholder: "arn:" }],
          exchangeCredentials: async (fields) => {
            if (!fields.externalId) throw new Error("external id missing");
            return { credentials: {}, scopes: [] };
          },
          serverFields: [{ name: "externalId", source: "orgAwsExternalId" }],
        },
      },
      { fields: { roleArn: "arn:aws:iam::123456789012:role/R" } },
      "org-with-no-id",
    );

    // Fail closed: no credentials come back, so nothing can be stored.
    expect(result).toEqual({
      ok: false,
      error: "external id missing",
      failure: { stage: "verify", code: "credential_rejected" },
    });
  });

  it("leaves apps without serverFields untouched", async () => {
    const result = await resolveConnectCredentials(
      "keyapp",
      apiKeyApp,
      { fields: { apiKey: "sk-123", externalId: "attacker" } },
      ORG,
    );
    // No serverFields declared → nothing is stripped; the field is just a
    // field, exactly as before.
    expect(result).toMatchObject({
      ok: true,
      credentials: { externalId: "attacker" },
    });
  });
});

describe("describeExchangeFailure", () => {
  it("logs a token endpoint's status and reason, found through the cause chain", () => {
    const upstream = new ClientCredentialsExchangeError(401, "invalid_client");
    const wrapped = new Error("Navan rejected this Client ID", {
      cause: upstream,
    });
    expect(describeExchangeFailure(wrapped)).toEqual({
      status: 401,
      error: "Token exchange failed (401): invalid_client",
    });
  });

  it("never logs the message of any other error, which may echo input", () => {
    let parseError: unknown;
    try {
      JSON.parse("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa not json");
    } catch (e) {
      parseError = e;
    }
    const logged = describeExchangeFailure(parseError);
    expect(logged).toEqual({ errorName: "SyntaxError" });
    expect(JSON.stringify(logged)).not.toContain("aaaaaaaa");
  });

  it("handles non-Error throws", () => {
    expect(describeExchangeFailure("boom")).toEqual({ errorName: "string" });
  });
});

describe("resolveConnectCredentials conditional fields", () => {
  it("never stores a PostgreSQL CA certificate under Encrypt only", async () => {
    const { postgres } = await import("./postgres");
    const fields = {
      password: "pw",
      host: "db.example.com",
      database: "app",
      username: "agent",
      sslmode: "require",
      sslrootcert: "stale, not even PEM",
    };
    const encrypt = await resolveConnectCredentials(
      "postgres",
      postgres,
      { fields },
      ORG,
    );
    expect(encrypt.ok).toBe(true);
    if (encrypt.ok)
      expect(encrypt.credentials).not.toHaveProperty("sslrootcert");
    const verify = await resolveConnectCredentials(
      "postgres",
      postgres,
      { fields: { ...fields, sslmode: "verify-full" } },
      ORG,
    );
    // Under Verify the same value is kept, and so validated.
    expect(verify).toMatchObject({
      ok: false,
      error: expect.stringMatching(/PEM/),
    });
  });
});
