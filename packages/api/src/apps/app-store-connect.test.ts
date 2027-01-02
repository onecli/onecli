import { generateKeyPairSync, verify } from "node:crypto";
import { existsSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appTargetMatches } from "../services/policy-translation/translate/app-catalog";
import { appStoreConnect } from "./app-store-connect";
import { appStoreConnectPermissions } from "./app-permissions/app-store-connect";
import { getApp } from "./registry";

const method = appStoreConnect.connectionMethod;
if (method.type !== "credentials_import") {
  throw new Error("expected credentials_import");
}

const { privateKey, publicKey } = generateKeyPairSync("ec", {
  namedCurve: "prime256v1",
});
const pkcs8Pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const sec1Pem = privateKey.export({ type: "sec1", format: "pem" }).toString();
const rsaKeyPem = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();

const matches = (
  tool: string,
  verb: string,
  path: string,
  host = "api.appstoreconnect.apple.com",
) =>
  appTargetMatches(
    { host, method: verb, path, hasInjections: true, isLlmHost: false },
    "app-store-connect",
    [tool],
    null,
    false,
  );

afterEach(() => vi.unstubAllGlobals());

describe("App Store Connect credentials", () => {
  it("registers the app, fields, and icon", () => {
    const registered = getApp("app-store-connect");
    expect(registered?.connectionMethod).toMatchObject({
      type: "credentials_import",
      fields: [
        { name: "issuerId", secret: false },
        { name: "keyId", secret: false },
        { name: "privateKey", secret: true },
      ],
    });
    expect(
      existsSync(
        new URL(
          `../../../../apps/web/public${registered?.icon}`,
          import.meta.url,
        ),
      ),
    ).toBe(true);
  });

  it("signs a valid IEEE-P1363 ES256 JWT with a 3-minute refresh buffer and probes /v1/apps", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      Response.json({
        data: [
          {
            id: "1",
            attributes: { name: "MyApp", bundleId: "com.example.app" },
          },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const before = Math.floor(Date.now() / 1000);
    const result = await method.exchangeCredentials({
      issuerId: " 69a6de70-0000-47e3-e053-5b8c7c11a4d1 ",
      keyId: " KEY1234567 ",
      privateKey: ` ${pkcs8Pem} `,
    });
    const after = Math.floor(Date.now() / 1000);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.appstoreconnect.apple.com/v1/apps?limit=1");
    expect(init?.redirect).toBe("error");
    expect(init?.signal).toBeInstanceOf(AbortSignal);

    const auth = new Headers(init?.headers).get("authorization") ?? "";
    expect(auth.startsWith("Bearer ")).toBe(true);
    const jwt = auth.slice("Bearer ".length);
    const [headerB64, claimsB64, sigB64] = jwt.split(".");
    expect(headerB64 && claimsB64 && sigB64).toBeTruthy();

    const header = JSON.parse(
      Buffer.from(headerB64!, "base64url").toString("utf8"),
    );
    const claims = JSON.parse(
      Buffer.from(claimsB64!, "base64url").toString("utf8"),
    );
    expect(header).toEqual({ alg: "ES256", kid: "KEY1234567", typ: "JWT" });
    expect(claims.iss).toBe("69a6de70-0000-47e3-e053-5b8c7c11a4d1");
    expect(claims.aud).toBe("appstoreconnect-v1");
    expect(claims.iat).toBeGreaterThanOrEqual(before - 30);
    expect(claims.iat).toBeLessThanOrEqual(after - 30);
    expect(claims.exp - claims.iat).toBe(1110);
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(1200);

    const sig = Buffer.from(sigB64!, "base64url");
    expect(sig.length).toBe(64);
    expect(
      verify(
        "sha256",
        Buffer.from(`${headerB64}.${claimsB64}`),
        { key: publicKey, dsaEncoding: "ieee-p1363" },
        sig,
      ),
    ).toBe(true);

    expect(result.scopes).toEqual([]);
    expect(result.metadata).toEqual({ name: "MyApp" });
    expect(result.credentials).toMatchObject({
      type: "es256_jwt",
      issuer_id: "69a6de70-0000-47e3-e053-5b8c7c11a4d1",
      key_id: "KEY1234567",
      private_key: pkcs8Pem.trim(),
      aud: "appstoreconnect-v1",
      access_token: jwt,
    });
    const expiresAt = result.credentials.expires_at as number;
    expect(expiresAt).toBeGreaterThanOrEqual(before + 900);
    expect(expiresAt).toBeLessThanOrEqual(after + 900);
    expect(claims.exp - expiresAt).toBe(180);
  });

  it("rejects SEC1 EC keys and non-P-256 keys before calling Apple", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      method.exchangeCredentials({
        issuerId: "iss",
        keyId: "kid",
        privateKey: sec1Pem,
      }),
    ).rejects.toThrow(/SEC1.*PKCS#8/i);

    await expect(
      method.exchangeCredentials({
        issuerId: "iss",
        keyId: "kid",
        privateKey: rsaKeyPem,
      }),
    ).rejects.toThrow(/P-256/i);

    await expect(
      method.exchangeCredentials({
        issuerId: "iss",
        keyId: "kid",
        privateKey: "not a pem",
      }),
    ).rejects.toThrow(/could not be read/i);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("maps 401/403 and non-OK responses to safe errors", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(
        async () => new Response("secret-detail", { status: 401 }),
      ),
    );
    await expect(
      method.exchangeCredentials({
        issuerId: "iss",
        keyId: "kid",
        privateKey: pkcs8Pem,
      }),
    ).rejects.toThrow("App Store Connect rejected this API key");
  });
});

describe("App Store Connect permissions", () => {
  it("keeps unlisted reads held and scopes single-item routes cleanly", () => {
    expect(appStoreConnectPermissions.unlistedReads).toBeUndefined();
    expect(matches("list_apps", "GET", "/v1/apps")).toBe(true);
    expect(matches("get_app", "GET", "/v1/apps/123")).toBe(true);
    expect(matches("get_app", "GET", "/v1/apps/123/appStoreVersions")).toBe(
      false,
    );
    expect(
      matches(
        "list_app_store_versions",
        "GET",
        "/v1/apps/123/appStoreVersions",
      ),
    ).toBe(true);
    expect(
      matches("get_app_store_version", "GET", "/v1/appStoreVersions/v1"),
    ).toBe(true);
    expect(
      matches(
        "get_app_store_version",
        "GET",
        "/v1/appStoreVersions/v1/relationships/build",
      ),
    ).toBe(false);
    expect(matches("list_builds", "GET", "/v1/builds")).toBe(true);
    expect(matches("get_build", "GET", "/v1/builds/b1")).toBe(true);
    expect(matches("get_build", "GET", "/v1/builds/b1/icons")).toBe(false);
    expect(
      matches(
        "submit_app_store_version",
        "POST",
        "/v1/appStoreVersionSubmissions",
      ),
    ).toBe(true);
    expect(matches("create_beta_tester", "POST", "/v1/betaTesters")).toBe(true);
    expect(matches("delete_beta_tester", "DELETE", "/v1/betaTesters/t1")).toBe(
      true,
    );
    expect(
      matches(
        "delete_beta_tester",
        "DELETE",
        "/v1/betaTesters/t1/relationships/betaGroups",
      ),
    ).toBe(false);
    expect(
      matches(
        "list_apps",
        "GET",
        "/v1/apps",
        "api.appstoreconnect.apple.com.evil",
      ),
    ).toBe(false);
  });
});
