import { ConnectInputError } from "./connect-input-error";
import type { AppDefinition, OAuthExchangeResult } from "./types";

const API_BASE = "https://api.appstoreconnect.apple.com";
const PROBE_URL = `${API_BASE}/v1/apps?limit=1`;
const AUDIENCE = "appstoreconnect-v1";

// Apple accepts ES256 JWTs up to 20 minutes (`exp - iat <= 1200`).
// Mint for 18 minutes while reporting a 15-minute `expires_at` so the gateway
// gets a 3-minute proactive refresh buffer (`connect.rs` checks `exp < now`).
const IAT_SKEW_SECS = 30;
const EXP_SECS = 1080;
const REFRESH_TTL_SECS = 900;

interface AppleAppsResponse {
  data?: Array<{
    id?: string;
    attributes?: {
      name?: string;
      bundleId?: string;
    };
  }>;
}

const signAppStoreConnectJwt = async (
  privateKeyPem: string,
  issuerId: string,
  keyId: string,
  now: number,
): Promise<string> => {
  if (privateKeyPem.includes("BEGIN EC PRIVATE KEY")) {
    throw new ConnectInputError(
      "SEC1 EC private keys are not supported. Paste the PKCS#8 .p8 key from App Store Connect (BEGIN PRIVATE KEY).",
    );
  }

  // Lazy-load node:crypto so registry.ts stays safe for client bundles.
  const { createPrivateKey, sign } = await import("node:crypto");

  let keyObject: ReturnType<typeof createPrivateKey>;
  try {
    keyObject = createPrivateKey({
      key: privateKeyPem,
      format: "pem",
      type: "pkcs8",
    });
  } catch {
    throw new ConnectInputError(
      "The .p8 private key could not be read. Paste the whole PKCS#8 PEM file, including its BEGIN and END lines.",
    );
  }

  if (
    keyObject.asymmetricKeyType !== "ec" ||
    keyObject.asymmetricKeyDetails?.namedCurve !== "prime256v1"
  ) {
    throw new ConnectInputError(
      "App Store Connect requires an EC P-256 (prime256v1) .p8 private key.",
    );
  }

  const header = { alg: "ES256", kid: keyId, typ: "JWT" };
  const claims = {
    iss: issuerId,
    iat: now - IAT_SKEW_SECS,
    exp: now + EXP_SECS,
    aud: AUDIENCE,
  };
  const unsigned = `${Buffer.from(JSON.stringify(header)).toString("base64url")}.${Buffer.from(
    JSON.stringify(claims),
  ).toString("base64url")}`;

  // Apple expects raw IEEE P1363 (r || s, 64 bytes), not Node's DER default.
  const signature = sign("sha256", Buffer.from(unsigned), {
    key: keyObject,
    dsaEncoding: "ieee-p1363",
  }).toString("base64url");

  return `${unsigned}.${signature}`;
};

const exchangeCredentials = async (
  fields: Record<string, string>,
): Promise<OAuthExchangeResult> => {
  const issuerId = fields.issuerId?.trim() ?? "";
  const keyId = fields.keyId?.trim() ?? "";
  const privateKey = fields.privateKey?.trim() ?? "";

  if (!issuerId || !keyId || !privateKey) {
    throw new ConnectInputError(
      "Issuer ID, Key ID, and private key (.p8) are required.",
    );
  }

  const now = Math.floor(Date.now() / 1000);
  const jwt = await signAppStoreConnectJwt(privateKey, issuerId, keyId, now);

  let res: Response;
  try {
    res = await fetch(PROBE_URL, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: "application/json",
      },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new Error(
      "Could not reach api.appstoreconnect.apple.com to verify the key.",
    );
  }

  if (res.status === 401 || res.status === 403) {
    throw new Error(
      "App Store Connect rejected this API key. Check the Issuer ID, Key ID, .p8 key, and key role.",
    );
  }
  if (!res.ok) {
    throw new Error(`App Store Connect verification failed: ${res.status}`);
  }

  const body = (await res.json().catch(() => null)) as AppleAppsResponse | null;
  const firstApp = body?.data?.[0];
  const appName = firstApp?.attributes?.name;
  const metadata = appName ? { name: appName } : undefined;

  return {
    credentials: {
      type: "es256_jwt",
      issuer_id: issuerId,
      key_id: keyId,
      private_key: privateKey,
      aud: AUDIENCE,
      access_token: jwt,
      expires_at: now + REFRESH_TTL_SECS,
    },
    scopes: [],
    metadata,
  };
};

export const appStoreConnect: AppDefinition = {
  id: "app-store-connect",
  name: "App Store Connect",
  apiDocsUrl:
    "https://developer.apple.com/documentation/appstoreconnectapi/generating-tokens-for-api-requests",
  icon: "/icons/app-store-connect.svg",
  description:
    "Manage TestFlight builds, beta testers, app metadata, and App Store versions.",
  connectionMethod: {
    type: "credentials_import",
    fields: [
      {
        name: "issuerId",
        label: "Issuer ID",
        description:
          "Your team's Issuer ID from App Store Connect (Users and Access > Integrations > Team Keys).",
        placeholder: "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
        secret: false,
      },
      {
        name: "keyId",
        label: "Key ID",
        description: "The 10-character Key ID for the Team Key.",
        placeholder: "XXXXXXXXXX",
        secret: false,
      },
      {
        name: "privateKey",
        label: "Private key (.p8)",
        description:
          "Full PKCS#8 PEM contents of your AuthKey_<KeyID>.p8 file (starts with BEGIN PRIVATE KEY).",
        placeholder:
          "-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----",
        secret: true,
      },
    ],
    exchangeCredentials,
  },
  labelHint: 'e.g. "ios-release", "team-key"',
};
