import { afterEach, describe, expect, it, vi } from "vitest";
import { twilio, normalizeTwilioRegion } from "./twilio";
import { twilioPermissions } from "./app-permissions/twilio";
import { pathMatches } from "../lib/path-match";

const exchange =
  twilio.connectionMethod.type === "credentials_import"
    ? twilio.connectionMethod.exchangeCredentials
    : undefined;
if (!exchange) throw new Error("twilio must expose exchangeCredentials");

const KEY = `SK${"a".repeat(32)}`;
const ACCOUNT = `AC${"b".repeat(32)}`;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status });

describe("twilio exchangeCredentials", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("probes Balance.json in the chosen region with Basic sid:secret, bounded", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(json(200, { account_sid: ACCOUNT }));
    vi.stubGlobal("fetch", fetchMock);
    await exchange({ region: "ie1", sid: ` ${KEY} `, secret: "s3cret\n" });
    expect(fetchMock).toHaveBeenCalledWith(
      `https://api.dublin.ie1.twilio.com/2010-04-01/Accounts/${KEY}/Balance.json`,
      {
        headers: {
          Authorization: `Basic ${Buffer.from(`${KEY}:s3cret`).toString("base64")}`,
        },
        signal: expect.any(AbortSignal),
      },
    );
  });

  it("stores only the joined pair and region; the Account SID names the connection", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(json(200, { account_sid: ACCOUNT })),
    );
    const result = await exchange({ region: "us1", sid: KEY, secret: "s" });
    expect(result.credentials).toEqual({
      access_token: `${KEY}:s`,
      region: "us1",
    });
    expect(result.metadata).toEqual({ name: ACCOUNT, tags: ["US1"] });
  });

  it("accepts the Account SID with the Auth Token", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(json(200, { account_sid: ACCOUNT })),
    );
    const result = await exchange({ region: "us1", sid: ACCOUNT, secret: "t" });
    expect(result.credentials).toEqual({
      access_token: `${ACCOUNT}:t`,
      region: "us1",
    });
    expect(result.metadata).toEqual({
      name: ACCOUNT,
      tags: ["US1", "Auth Token"],
    });
  });

  // Twilio's 401 codes: 20003 (wrong secret, other region) and 70051 (a key
  // that failed authorization, Restricted keys missing a permission included).
  it.each([20003, 70051])(
    "hard-fails on 401 / %i, naming the region and Restricted keys",
    async (code) => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json(401, { code })));
      await expect(
        exchange({ region: "au1", sid: KEY, secret: "bad" }),
      ).rejects.toThrow(
        /rejected these credentials in the AU1 region.*Restricted key/,
      );
    },
  );

  it("never hard-fails when Twilio is unreachable or errors", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    await expect(
      exchange({ region: "us1", sid: KEY, secret: "s" }),
    ).resolves.toMatchObject({
      credentials: { access_token: `${KEY}:s` },
      metadata: { name: "Twilio" },
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json(503, {})));
    await expect(
      exchange({ region: "us1", sid: KEY, secret: "s" }),
    ).resolves.toMatchObject({ metadata: { name: "Twilio" } });
  });

  it("ignores a malformed account_sid in the response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(json(200, { account_sid: "evil.example" })),
    );
    const result = await exchange({ region: "us1", sid: KEY, secret: "s" });
    expect(result.metadata).toEqual({ name: "Twilio", tags: ["US1"] });
  });

  it.each([
    [{ region: "jp1", sid: KEY, secret: "s" }, /Region must be/],
    [
      { region: "us1", sid: "not-a-sid", secret: "s" },
      /should be an API key SID/,
    ],
    [{ region: "us1", sid: `SK${"a".repeat(31)}`, secret: "s" }, /should be/],
    // Twilio SIDs open with an uppercase prefix.
    [{ region: "us1", sid: `sk${"a".repeat(32)}`, secret: "s" }, /should be/],
    [{ region: "us1", sid: KEY, secret: "  " }, /secret .* is required/],
  ])("rejects bad input %j before calling Twilio", async (fields, error) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(exchange(fields)).rejects.toThrow(error);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("normalizes regions case- and whitespace-insensitively", () => {
    expect(normalizeTwilioRegion(" IE1 ")).toBe("ie1");
    expect(normalizeTwilioRegion("us2")).toBeNull();
  });
});

// Which tools a request falls under, on any of the three regional hosts.
const toolsFor = (host: string, method: string, path: string) =>
  twilioPermissions.groups
    .flatMap((g) => g.tools)
    .filter((t) => {
      const hosts = [t.hostPattern, ...(t.hostAliasPatterns ?? [])];
      const methods = t.methods ?? (t.method ? [t.method] : null);
      const patterns = [t.pathPattern, ...(t.aliasPatterns ?? [])];
      return (
        hosts.includes(host) &&
        (methods === null || methods.includes(method)) &&
        patterns.some((p) => pathMatches(path, p))
      );
    })
    .map((t) => t.id);

const readIds = new Set(
  twilioPermissions.groups
    .filter((g) => g.category === "read")
    .flatMap((g) => g.tools.map((t) => t.id)),
);

describe("twilio permission catalog", () => {
  const A = `/2010-04-01/Accounts/${ACCOUNT}`;
  it.each([
    [
      "api.twilio.com",
      "GET",
      `${A}/Messages.json?PageSize=20`,
      ["read_messages"],
    ],
    ["api.twilio.com", "GET", `${A}/Messages/SM1.json`, ["read_messages"]],
    [
      "api.twilio.com",
      "GET",
      `${A}/Messages/SM1/Media.json`,
      ["read_messages"],
    ],
    ["api.twilio.com", "POST", `${A}/Messages.json`, ["send_message"]],
    [
      "api.dublin.ie1.twilio.com",
      "POST",
      `${A}/Messages.json`,
      ["send_message"],
    ],
    ["api.twilio.com", "POST", `${A}/Messages/SM1.json`, ["manage_messages"]],
    ["api.twilio.com", "DELETE", `${A}/Messages/SM1.json`, ["manage_messages"]],
    ["api.twilio.com", "GET", `${A}/Calls.json`, ["read_calls"]],
    ["api.twilio.com", "POST", `${A}/Calls.json`, ["place_call"]],
    ["api.twilio.com", "POST", `${A}/Calls/CA1.json`, ["manage_calls"]],
    ["api.twilio.com", "GET", `${A}/Recordings.json`, ["read_calls"]],
    [
      "api.twilio.com",
      "GET",
      `${A}/IncomingPhoneNumbers.json`,
      ["read_phone_numbers"],
    ],
    [
      "api.twilio.com",
      "GET",
      `${A}/AvailablePhoneNumbers/US/Local.json`,
      ["read_phone_numbers"],
    ],
    [
      "api.twilio.com",
      "POST",
      `${A}/IncomingPhoneNumbers.json`,
      ["manage_phone_numbers"],
    ],
    [
      "api.twilio.com",
      "DELETE",
      `${A}/IncomingPhoneNumbers/PN1.json`,
      ["manage_phone_numbers"],
    ],
    ["api.twilio.com", "GET", `${A}/Balance.json`, ["read_usage"]],
    ["api.twilio.com", "GET", `${A}/Usage/Records.json`, ["read_usage"]],
    [
      "lookups.twilio.com",
      "GET",
      "/v2/PhoneNumbers/+14155552671",
      ["lookup_phone_number"],
    ],
    [
      "messaging.sydney.au1.twilio.com",
      "GET",
      "/v1/Services",
      ["read_messaging_services"],
    ],
    [
      "verify.twilio.com",
      "POST",
      "/v2/Services/VA1/Verifications",
      ["send_verification"],
    ],
    [
      "verify.twilio.com",
      "POST",
      "/v2/Services/VA1/VerificationCheck",
      ["send_verification"],
    ],
    [
      "verify.twilio.com",
      "GET",
      "/v2/Services/VA1/Verifications/VE1",
      ["read_verify_services"],
    ],
    [
      "verify.twilio.com",
      "POST",
      "/v2/Services/VA1/Verifications/VE1",
      ["update_verification"],
    ],
    ["verify.twilio.com", "POST", "/v2/Services", ["manage_verify_services"]],
    [
      "conversations.twilio.com",
      "POST",
      "/v1/Conversations/CH1/Messages",
      ["manage_conversations"],
    ],
  ])("%s %s %s → %j", (host, method, path, expected) => {
    expect(toolsFor(host, method, path)).toEqual(expected);
  });

  it("keeps every message, call, and number purchase out of the read tools", () => {
    for (const [host, method, path] of [
      ["api.twilio.com", "POST", `${A}/Messages.json`],
      ["api.twilio.com", "POST", `${A}/Calls.json`],
      ["api.twilio.com", "POST", `${A}/IncomingPhoneNumbers.json`],
      ["verify.twilio.com", "POST", "/v2/Services/VA1/Verifications"],
    ] as const) {
      for (const id of toolsFor(host, method, path)) {
        expect(readIds.has(id), `${method} ${path} → ${id}`).toBe(false);
      }
    }
  });

  it("covers every tool on all three regional hosts", () => {
    for (const t of twilioPermissions.groups.flatMap((g) => g.tools)) {
      const product = t.hostPattern.replace(/\.twilio\.com$/, "");
      expect(t.hostAliasPatterns).toEqual([
        `${product}.dublin.ie1.twilio.com`,
        `${product}.sydney.au1.twilio.com`,
      ]);
    }
  });

  it("covers nothing on hosts outside the API", () => {
    expect(toolsFor("www.twilio.com", "GET", `${A}/Messages.json`)).toEqual([]);
    expect(
      toolsFor("console.twilio.com", "POST", `${A}/Messages.json`),
    ).toEqual([]);
  });

  // Twilio answers the Account resource with the Auth Token (the
  // subaccounts' too, on the list). Matching no tool keeps those requests on
  // the service's own level, so allowing the read tools alone never hands
  // an agent the master credential.
  it("keeps the credential-returning Account resource out of every tool", () => {
    const accountPaths = [`${A}.json`, "/2010-04-01/Accounts.json"];
    for (const host of [
      "api.twilio.com",
      "api.dublin.ie1.twilio.com",
      "api.sydney.au1.twilio.com",
    ]) {
      for (const path of accountPaths) {
        for (const method of ["GET", "POST"]) {
          expect(
            toolsFor(host, method, path),
            `${method} ${host}${path}`,
          ).toEqual([]);
        }
      }
    }
  });

  // Approving a verification passes it without its code: a write of its own,
  // never something allowing "Send a verification code" also allows.
  it("keeps approving a verification apart from sending one", () => {
    const approve = toolsFor(
      "verify.twilio.com",
      "POST",
      "/v2/Services/VA1/Verifications/VE1",
    );
    expect(approve).toEqual(["update_verification"]);
    expect(approve.some((id) => readIds.has(id))).toBe(false);
  });
});

describe("twilio, what a key may do", () => {
  afterEach(() => vi.unstubAllGlobals());

  const method = twilio.connectionMethod;
  if (method.type !== "credentials_import" || !method.grant)
    throw new Error("twilio must have a grant");
  const readGrant = method.grant.read;

  const SECRET = "s3cret-value";
  const stored = { access_token: `${KEY}:${SECRET}`, region: "us1" };
  const keyAnswer = (policy: unknown, sid = KEY) =>
    json(200, { sid, friendly_name: "a key", policy });
  const FULL = [
    "twilio:checked",
    ...twilioPermissions.groups
      .flatMap((group) => group.tools.map((tool) => tool.id))
      .filter((id) => id !== "read_usage")
      .map((id) => `twilio:${id}`),
  ];

  it("asks Twilio for the key's own resource, with the key, bounded", async () => {
    const fetchMock = vi.fn().mockResolvedValue(keyAnswer(null));
    vi.stubGlobal("fetch", fetchMock);
    await readGrant(stored);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      `https://iam.twilio.com/v1/Keys/${KEY}`,
      {
        headers: {
          Authorization: `Basic ${Buffer.from(`${KEY}:${SECRET}`).toString("base64")}`,
        },
        redirect: "error",
        signal: expect.any(AbortSignal),
      },
    );
  });

  // Twilio's page shows `policy: null` for a key that is not Restricted.
  it("keeps every entry for a key with no policy", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(keyAnswer(null)));
    const grant = await readGrant(stored);
    expect([...(grant ?? [])].sort()).toEqual([...FULL].sort());
  });

  it("keeps the tools a Restricted key's permissions reach, and no other", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        keyAnswer({
          allow: [
            "/twilio/messaging/messages/read",
            "twilio/messaging/messages/create",
            "/twilio/lookup/phone-numbers/read",
            // Of a product the app has no tool for.
            "/twilio/studio/flows/list",
          ],
        }),
      ),
    );
    expect(await readGrant(stored)).toEqual([
      "twilio:checked",
      "twilio:read_messages",
      "twilio:lookup_phone_number",
      "twilio:send_message",
    ]);
  });

  it.each([
    ["/twilio/messaging/messages/list", "read_messages"],
    ["/twilio/messaging/messages.media/read", "read_messages"],
    ["/twilio/messaging/messages/delete", "manage_messages"],
    ["/twilio/voice/calls/list", "read_calls"],
    ["/twilio/voice/recordings/read", "read_calls"],
    ["/twilio/voice/calls/create", "place_call"],
    ["/twilio/voice/calls/update", "manage_calls"],
    ["/twilio/voice/recordings/delete", "manage_calls"],
    ["twilio/phone-numbers/active-numbers/list", "read_phone_numbers"],
    ["twilio/phone-numbers/available-numbers/list", "read_phone_numbers"],
    ["/twilio/voice/outgoing-caller-ids/list", "read_phone_numbers"],
    ["twilio/phone-numbers/active-numbers/create", "manage_phone_numbers"],
    ["twilio/messaging/services/list", "read_messaging_services"],
    ["twilio/messaging/services.phonenumbers/read", "read_messaging_services"],
    ["twilio/messaging/services/update", "manage_messaging_services"],
    ["twilio/verify/service/list", "read_verify_services"],
    ["twilio/verify/verification/read", "read_verify_services"],
    ["twilio/verify/verification/create", "send_verification"],
    ["twilio/verify/verification-check/create", "send_verification"],
    ["twilio/verify/verification/update", "update_verification"],
    ["twilio/verify/service/delete", "manage_verify_services"],
    ["/twilio/conversations-classic/messages/list", "read_conversations"],
    ["/twilio/conversations-classic/messages/create", "manage_conversations"],
    // A chat service is listed and made on the path the tools match too.
    ["/twilio/conversations-classic/services/list", "read_conversations"],
    ["/twilio/conversations-classic/services/read", "read_conversations"],
    ["/twilio/conversations-classic/services/create", "manage_conversations"],
    ["/twilio/conversations-classic/services/delete", "manage_conversations"],
  ])("%s alone keeps only %s", async (permission, tool) => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(keyAnswer({ allow: [permission] })),
    );
    expect(await readGrant(stored)).toEqual([
      "twilio:checked",
      `twilio:${tool}`,
    ]);
  });

  // Permissions for calls no tool makes: keys, a verify safe list,
  // conversation credentials.
  it("keeps only the mark for permissions no tool is waiting on", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        keyAnswer({
          allow: [
            "/twilio/iam/api-keys/read",
            "twilio/verify/safelist/create",
            "/twilio/conversations-classic/credentials/list",
          ],
        }),
      ),
    );
    expect(await readGrant(stored)).toEqual(["twilio:checked"]);
  });

  it("answers an empty policy as a key that holds nothing", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(keyAnswer({ allow: [] })));
    expect(await readGrant(stored)).toEqual(["twilio:checked"]);
  });

  // A permission under a product a tool is in that the sheets did not name
  // when they were read is one Twilio added since. What it opens is not
  // known, so the key is not taken to lack anything.
  it.each([
    "/twilio/messaging/messages.bulk/create",
    "twilio/voice/calls/transfer",
    "/twilio/verify/passkeys/create",
    "twilio/conversations-classic/services/archive",
  ])("concludes nothing of a key that holds %s", async (permission) => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          keyAnswer({ allow: ["/twilio/messaging/messages/list", permission] }),
        ),
    );
    expect(await readGrant(stored)).toBeNull();
  });

  it("reads past a permission of a product no tool is in", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        keyAnswer({
          allow: [
            "/twilio/studio/flows/read",
            "/twilio/some-new-product/things/create",
            "/twilio/messaging/messages/list",
          ],
        }),
      ),
    );
    expect(await readGrant(stored)).toEqual([
      "twilio:checked",
      "twilio:read_messages",
    ]);
  });

  // 401 and 403: a Standard key, or a Restricted one without the
  // permission to read keys. The key is not known to hold or lack
  // anything, and a grant read while it could still be asked is no longer
  // known to be true, so the answer is the empty grant, which replaces it.
  it.each([401, 403])("answers a %i with the empty grant", async (status) => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(json(status, { code: 20003 })),
    );
    expect(await readGrant(stored)).toEqual([]);
  });

  // 404 and 5xx say nothing, and what is stored stays.
  it.each([404, 429, 500, 503])(
    "concludes nothing from a %i",
    async (status) => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(json(status, { code: 20003 })),
      );
      expect(await readGrant(stored)).toBeNull();
    },
  );

  it("concludes nothing when Twilio does not answer in time", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new DOMException("timed out", "TimeoutError")),
    );
    expect(await readGrant(stored)).toBeNull();
  });

  it.each([
    ["not JSON", new Response("<html>", { status: 200 })],
    ["null", json(200, null)],
    ["a list", json(200, [])],
    ["no policy", json(200, { sid: KEY })],
    ["another key's answer", keyAnswer(null, `SK${"c".repeat(32)}`)],
    ["a policy that is a string", keyAnswer("allow")],
    ["a policy that is a list", keyAnswer([])],
    ["a policy with no allow", keyAnswer({})],
    ["a policy with more than allow", keyAnswer({ allow: [], deny: [] })],
    ["an allow that is no list", keyAnswer({ allow: "x" })],
    ["an entry that is no string", keyAnswer({ allow: [1] })],
    ["a pattern", keyAnswer({ allow: ["/twilio/messaging/*"] })],
    ["an entry that is no permission", keyAnswer({ allow: ["messages"] })],
  ])("concludes nothing from an answer it cannot read: %s", async (_, res) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(res));
    expect(await readGrant(stored)).toBeNull();
  });

  it("asks nothing for the Account SID with the Auth Token", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(
      await readGrant({ access_token: `${ACCOUNT}:token`, region: "us1" }),
    ).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // The Key resource is documented on iam.twilio.com alone.
  it.each(["ie1", "au1"])("asks nothing for a key of %s", async (region) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(await readGrant({ ...stored, region })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [{}],
    [{ access_token: KEY, region: "us1" }],
    [{ access_token: `${KEY}:`, region: "us1" }],
    [{ access_token: `${KEY}:${SECRET}` }],
    [{ access_token: `${KEY}:${SECRET}`, region: "evil.example" }],
    [{ access_token: `x/../y:${SECRET}`, region: "us1" }],
    [{ access_token: 7, region: "us1" }],
  ])("asks nothing with stored credentials it cannot use: %j", async (c) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(await readGrant(c)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("never returns anything of the secret", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        json(200, {
          sid: KEY,
          secret: SECRET,
          policy: { allow: ["/twilio/messaging/messages/read"] },
        }),
      ),
    );
    expect(JSON.stringify(await readGrant(stored))).not.toContain(SECRET);
  });

  describe("at connect", () => {
    const answers = (key: Response) =>
      vi.fn(async (url: string) =>
        url.includes("iam.twilio.com")
          ? key
          : json(200, { account_sid: ACCOUNT }),
      );

    it("keeps the grant of a key that can read itself", async () => {
      const fetchMock = answers(
        keyAnswer({ allow: ["/twilio/messaging/messages/create"] }),
      );
      vi.stubGlobal("fetch", fetchMock);
      const result = await exchange({ region: "us1", sid: KEY, secret: "s" });
      expect(result.scopes).toEqual(["twilio:checked", "twilio:send_message"]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(result.scopes)).not.toContain(':s"');
    });

    it("keeps nothing for a key that may not read itself", async () => {
      vi.stubGlobal("fetch", answers(json(401, { code: 20003 })));
      const result = await exchange({ region: "us1", sid: KEY, secret: "s" });
      expect(result.scopes).toEqual([]);
      expect(result.metadata).toEqual({ name: ACCOUNT, tags: ["US1"] });
    });

    it("asks only the balance for an Auth Token, another region, or a Twilio that did not answer", async () => {
      const fetchMock = answers(keyAnswer(null));
      vi.stubGlobal("fetch", fetchMock);
      const token = await exchange({
        region: "us1",
        sid: ACCOUNT,
        secret: "t",
      });
      const dublin = await exchange({ region: "ie1", sid: KEY, secret: "s" });
      expect(token.scopes).toEqual([]);
      expect(dublin.scopes).toEqual([]);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      const down = vi.fn().mockResolvedValue(json(503, {}));
      vi.stubGlobal("fetch", down);
      const result = await exchange({ region: "us1", sid: KEY, secret: "s" });
      expect(result.scopes).toEqual([]);
      expect(down).toHaveBeenCalledTimes(1);
    });
  });
});
