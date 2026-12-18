import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The gateway client for a vault's password managers, through the real
// options builder: only the session is faked.

vi.mock("@/lib/gateway-url", () => ({
  getGatewayApiUrl: () => "https://gw.test",
}));
vi.mock("@/lib/api-fetch", () => ({
  getAuthToken: async () => "session-token",
}));

const { GatewaySourceError, pair, pairingCodeParts, status, unpair } =
  await import("./gateway-sources");

const gatewayFetch =
  vi.fn<(input: string, init?: RequestInit) => Promise<Response>>();

const json = (body: unknown, code = 200) =>
  new Response(JSON.stringify(body), { status: code });

const call = (n = 0) => {
  const init = gatewayFetch.mock.calls[n]?.[1];
  return {
    url: gatewayFetch.mock.calls[n]?.[0],
    method: init?.method,
    body: init?.body,
    vault: new Headers(init?.headers).get("X-Workspace-Id"),
    contentType: new Headers(init?.headers).get("Content-Type"),
  };
};

const PSK = "a".repeat(64);
const FINGERPRINT = "0123456789abcdefABCDEF".padEnd(64, "7");
const CODE = `${PSK}_${FINGERPRINT}`;
const TOKEN = "ops_planted-service-account-token-0123456789";
const ECHO = "echoed-back-by-the-gateway-9876543210";

const failure = async (run: Promise<unknown>) => {
  const error: unknown = await run.catch((e: unknown) => e);
  if (!(error instanceof GatewaySourceError)) {
    throw new Error("the call did not fail with the client's own error");
  }
  return error;
};

beforeEach(() => {
  vi.stubGlobal("fetch", gatewayFetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
  gatewayFetch.mockReset();
});

describe("status", () => {
  it("asks the gateway for one password manager, naming the vault given", async () => {
    gatewayFetch.mockResolvedValue(
      json({ connected: true, name: null, status_data: null }),
    );
    await status("vault-1", "bitwarden");
    expect(gatewayFetch).toHaveBeenCalledTimes(1);
    expect(call().url).toBe("https://gw.test/v1/vault/bitwarden/status");
    expect(call().method).toBe("GET");
    expect(call().body).toBeUndefined();
    expect(call().vault).toBe("vault-1");
  });

  it("names the vault given, each call its own", async () => {
    gatewayFetch.mockResolvedValue(json({ connected: false }));
    await status("vault-2", "onepassword");
    expect(call().url).toBe("https://gw.test/v1/vault/onepassword/status");
    expect(call().vault).toBe("vault-2");
  });

  it.each([
    [{ connected: true, status_data: null }, true, true],
    [{ connected: true, status_data: { last_error: null } }, true, true],
    [{ connected: true, status_data: { last_error: "down" } }, true, false],
    [{ connected: false, status_data: { last_error: "down" } }, true, false],
    [{ connected: false, status_data: { last_error: null } }, true, false],
    [{ connected: false, status_data: null }, false, false],
    [{ connected: false, name: null }, false, false],
  ])("reads %j as paired %s, reachable %s", async (body, paired, reachable) => {
    gatewayFetch.mockResolvedValue(json(body));
    expect(await status("vault-1", "bitwarden")).toEqual({ paired, reachable });
  });

  it("carries Keeper's safe detail: no shared records, a reference it could not read", async () => {
    gatewayFetch.mockResolvedValue(
      json({
        connected: true,
        status_data: {
          last_error: null,
          reason: "no_records",
          resolve_error: {
            ref: "keeper://U/field/f",
            message: "no such field",
          },
        },
      }),
    );
    expect(await status("vault-1", "keepersecurity")).toEqual({
      paired: true,
      reachable: true,
      reason: "no_records",
      resolveError: { ref: "keeper://U/field/f", message: "no such field" },
    });
  });

  it("drops detail of a shape it does not know, keeping the status", async () => {
    gatewayFetch.mockResolvedValue(
      json({
        connected: true,
        status_data: { reason: 7, resolve_error: "x" },
      }),
    );
    expect(await status("vault-1", "keepersecurity")).toEqual({
      paired: true,
      reachable: true,
    });
  });

  it("returns nothing of the gateway's own words", async () => {
    gatewayFetch.mockResolvedValue(
      json({
        connected: false,
        name: ECHO,
        status_data: { last_error: ECHO, fingerprint: ECHO },
      }),
    );
    const answer = await status("vault-1", "bitwarden");
    expect(JSON.stringify(answer)).not.toContain(ECHO);
  });

  it("fails on an answer that is not the gateway's shape", async () => {
    gatewayFetch.mockResolvedValue(new Response("<html>", { status: 200 }));
    expect((await failure(status("vault-1", "bitwarden"))).kind).toBe("failed");
  });

  it("fails as not yours when the gateway refuses the vault", async () => {
    gatewayFetch.mockResolvedValue(
      new Response("vault not found", { status: 401 }),
    );
    expect((await failure(status("vault-1", "bitwarden"))).kind).toBe(
      "not_yours",
    );
  });
});

describe("pairingCodeParts", () => {
  it("splits a whole code into its two halves", () => {
    expect(pairingCodeParts(CODE)).toEqual({
      psk: PSK,
      fingerprint: FINGERPRINT,
    });
    expect(pairingCodeParts(`  ${CODE}\n`)).toEqual({
      psk: PSK,
      fingerprint: FINGERPRINT,
    });
  });

  it.each([
    ["nothing", ""],
    ["one half", PSK],
    ["a short half", `${PSK}_${"b".repeat(63)}`],
    ["a long half", `${PSK}_${"b".repeat(65)}`],
    ["three halves", `${PSK}_${FINGERPRINT}_${PSK}`],
    ["a half that is not hex", `${PSK}_${"z".repeat(64)}`],
  ])("reads %s as no code", (_what, code) => {
    expect(pairingCodeParts(code)).toBeNull();
  });
});

describe("pair", () => {
  it("sends a 1Password token in the body, naming the vault given", async () => {
    gatewayFetch.mockResolvedValue(json({ status: "paired" }));
    await pair("vault-1", { provider: "onepassword", token: `  ${TOKEN} ` });
    expect(gatewayFetch).toHaveBeenCalledTimes(1);
    expect(call().url).toBe("https://gw.test/v1/vault/onepassword/pair");
    expect(call().method).toBe("POST");
    expect(call().vault).toBe("vault-1");
    expect(call().contentType).toBe("application/json");
    expect(JSON.parse(String(call().body))).toEqual({
      service_account_token: TOKEN,
    });
  });

  it("sends a Bitwarden code as its two halves", async () => {
    gatewayFetch.mockResolvedValue(json({ status: "paired" }));
    await pair("vault-1", { provider: "bitwarden", pairingCode: CODE });
    expect(call().url).toBe("https://gw.test/v1/vault/bitwarden/pair");
    expect(call().vault).toBe("vault-1");
    expect(JSON.parse(String(call().body))).toEqual({
      psk_hex: PSK,
      fingerprint_hex: FINGERPRINT,
    });
  });

  it("puts what was typed in the body only, never in the URL or a header", async () => {
    gatewayFetch.mockResolvedValue(json({ status: "paired" }));
    await pair("vault-1", { provider: "onepassword", token: TOKEN });
    const init = gatewayFetch.mock.calls[0]?.[1];
    expect(call().url).not.toContain(TOKEN);
    expect(JSON.stringify(init?.headers ?? {})).not.toContain(TOKEN);
  });

  it("returns nothing, whatever the gateway answers", async () => {
    gatewayFetch.mockResolvedValue(
      json({ status: "paired", display_name: ECHO }),
    );
    expect(
      await pair("vault-1", { provider: "onepassword", token: TOKEN }),
    ).toBeUndefined();
  });

  it.each([
    ["an empty token", { provider: "onepassword", token: "   " } as const],
    ["half a code", { provider: "bitwarden", pairingCode: PSK } as const],
  ])("sends nothing for %s", async (_what, input) => {
    expect((await failure(pair("vault-1", input))).kind).toBe("malformed");
    expect(gatewayFetch).not.toHaveBeenCalled();
  });

  it.each([
    [`token validation failed: ${ECHO}`, "rejected"],
    [`PSK pairing failed: ${ECHO}`, "rejected"],
    [`failed to connect remote client: ${ECHO}`, "no_answer"],
    ["missing service_account_token", "malformed"],
    [`invalid PSK: ${ECHO}`, "malformed"],
    ["invalid fingerprint: must be 32 hex-encoded bytes", "malformed"],
    ["vault not found", "not_yours"],
    [`unknown vault provider: ${ECHO}`, "failed"],
    [`encryption failed: ${ECHO}`, "failed"],
    [ECHO, "failed"],
  ])("reads the gateway's %j as %s", async (sentence, kind) => {
    gatewayFetch.mockResolvedValue(json({ error: sentence }, 400));
    const error = await failure(
      pair("vault-1", { provider: "onepassword", token: TOKEN }),
    );
    expect(error.kind).toBe(kind);
  });

  it("keeps nothing of the gateway's sentence, nor of what was typed, in the error", async () => {
    gatewayFetch.mockResolvedValue(
      json({ error: `token validation failed: ${ECHO} ${TOKEN}` }, 400),
    );
    const error = await failure(
      pair("vault-1", { provider: "onepassword", token: TOKEN }),
    );
    const all = `${error.message} ${String(error.stack)} ${JSON.stringify(error)} ${JSON.stringify(Object.entries(error))}`;
    expect(all).not.toContain(ECHO);
    expect(all).not.toContain(TOKEN);
    expect(Object.keys(error).sort()).toEqual(["kind", "name"]);
  });

  it.each([401, 403, 404])(
    "reads a %d as not yours, whatever it says",
    async (code) => {
      gatewayFetch.mockResolvedValue(json({ error: ECHO }, code));
      const error = await failure(
        pair("vault-1", { provider: "onepassword", token: TOKEN }),
      );
      expect(error.kind).toBe("not_yours");
    },
  );

  it("reads an answer that is not JSON as failed", async () => {
    gatewayFetch.mockResolvedValue(new Response(ECHO, { status: 502 }));
    const error = await failure(
      pair("vault-1", { provider: "onepassword", token: TOKEN }),
    );
    expect(error.kind).toBe("failed");
  });

  it("reads a gateway that cannot be reached as unreachable", async () => {
    gatewayFetch.mockRejectedValue(new TypeError(`Failed to fetch ${ECHO}`));
    const error = await failure(
      pair("vault-1", { provider: "onepassword", token: TOKEN }),
    );
    expect(error.kind).toBe("unreachable");
    expect(error.message).not.toContain(ECHO);
  });
});

// The options builder reads an empty vault as none given, and the gateway
// would then act on the person's default vault.
describe("an empty vault", () => {
  it.each(["", "  "])("sends nothing (%j)", async (vault) => {
    const calls = [
      () => status(vault, "bitwarden"),
      () => pair(vault, { provider: "onepassword", token: TOKEN }),
      () => pair(vault, { provider: "bitwarden", pairingCode: CODE }),
      () => unpair(vault, "bitwarden"),
    ];
    for (const one of calls)
      await expect(one()).rejects.toThrow("No vault to ask about.");
    expect(gatewayFetch).not.toHaveBeenCalled();
  });

  it("the refusal holds nothing of what was typed", async () => {
    const error: unknown = await pair("", {
      provider: "onepassword",
      token: TOKEN,
    }).catch((e: unknown) => e);
    expect(String(error)).not.toContain(TOKEN);
  });
});

describe("unpair", () => {
  it("sends DELETE with no body, naming the vault given", async () => {
    gatewayFetch.mockResolvedValue(json({ status: "disconnected" }));
    expect(await unpair("vault-1", "bitwarden")).toBeUndefined();
    expect(gatewayFetch).toHaveBeenCalledTimes(1);
    expect(call().url).toBe("https://gw.test/v1/vault/bitwarden/pair");
    expect(call().method).toBe("DELETE");
    expect(call().body).toBeUndefined();
    expect(call().contentType).toBeNull();
    expect(call().vault).toBe("vault-1");
  });

  it("reads a server error as failed, and keeps none of its words", async () => {
    gatewayFetch.mockResolvedValue(json({ error: ECHO }, 500));
    const error = await failure(unpair("vault-1", "onepassword"));
    expect(error.kind).toBe("failed");
    expect(error.message).not.toContain(ECHO);
  });
});
