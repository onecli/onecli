import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

/** The server's pepper secret in these tests: the vector file's third source. */
const CURRENT = "pepper-vector-source-0123456789abcdefghijklmnopq";
const OLD = "an-older-pepper-value-0123456789abcdefghijklmn";
const OTHER = "a-value-in-neither-list-0123456789abcdefghijkl";

vi.hoisted(() => {
  process.env.CREDENTIAL_PEPPER_SECRET =
    "pepper-vector-source-0123456789abcdefghijklmnopq";
  delete process.env.CREDENTIAL_PEPPER_SECRET_OLD;
});

const {
  CREDENTIAL_PEPPER_LABEL,
  CREDENTIAL_PREFIXES,
  derivePepper,
  encodeSecret,
  hashCredential,
  hashWithPepper,
  hashesEqual,
  makeCredential,
  parseCredential,
  matchCredential,
} = await import("./credentials");

/** True when the token hashes to the stored hash under any pepper. */
const verifies = (
  module: { matchCredential: typeof matchCredential },
  token: string,
  storedHash: string,
): boolean => module.matchCredential(token, storedHash) !== null;
const here = { matchCredential };

// Shared vectors: the gateway must assert the same file byte for byte.
const VECTORS = fileURLToPath(
  new URL("./credentials-vectors.json", import.meta.url),
);

/** A token or secret is stored as one string or as parts joined in order:
 * a random-looking value is split so the file never holds a whole one. */
const tokenText = z
  .union([z.string(), z.array(z.string()).min(2)])
  .transform((v) => (Array.isArray(v) ? v.join("") : v));

const vectorsSchema = z.object({
  label: z.string(),
  secretBytes: z.array(z.object({ bytes: z.string(), secret: tokenText })),
  cases: z.array(
    z.object({
      source: z.string(),
      pepper: z.string(),
      kind: z.string(),
      token: tokenText,
      hash: z.string(),
    }),
  ),
});

const vectors = vectorsSchema.parse(JSON.parse(readFileSync(VECTORS, "utf8")));

/** RFC 5869 by hand, so the vectors do not only check node against itself. */
const hkdfByHand = (ikm: string, info: string): Buffer => {
  const prk = createHmac("sha256", Buffer.alloc(32)).update(ikm).digest();
  return createHmac("sha256", prk)
    .update(Buffer.concat([Buffer.from(info), Buffer.from([1])]))
    .digest();
};

describe("credential vectors (shared with the gateway)", () => {
  // An auth key is sent to the API only, so the file has none.
  it("covers every kind the gateway hashes and three sources", () => {
    expect(vectors.label).toBe(CREDENTIAL_PEPPER_LABEL);
    expect(new Set(vectors.cases.map((c) => c.kind))).toEqual(
      new Set(["key", "agentSession", "legacy"]),
    );
    expect(new Set(vectors.cases.map((c) => c.source)).size).toBe(3);
  });

  it.each(vectors.cases)("derives the pepper for $kind", (c) => {
    expect(derivePepper(c.source).toString("hex")).toBe(c.pepper);
    expect(hkdfByHand(c.source, vectors.label).toString("hex")).toBe(c.pepper);
  });

  it.each(vectors.cases)("hashes $token", (c) => {
    expect(hashWithPepper(c.token, Buffer.from(c.pepper, "hex"))).toBe(c.hash);
  });

  it("hashes with the server pepper (the CREDENTIAL_PEPPER_SECRET source)", () => {
    const current = vectors.cases.filter((c) => c.source === CURRENT);
    expect(current.length).toBe(4);
    for (const c of current) expect(hashCredential(c.token)).toBe(c.hash);
  });

  it.each(vectors.secretBytes)("encodes bytes $bytes", (v) => {
    expect(encodeSecret(Buffer.from(v.bytes, "hex"))).toBe(v.secret);
  });

  it("a different source gives a different hash (positive control)", () => {
    const [a, b] = ["s1", "s2"].map((s) =>
      hashWithPepper("oc_key_x", derivePepper(s)),
    );
    expect(a).not.toBe(b);
  });
});

/** A fresh copy of the module under the given env, then the env restored. */
const withPepperEnv = async (
  env: { current?: string; old?: string; gateway?: string },
  body: (fresh: typeof import("./credentials")) => void,
) => {
  const names = [
    "CREDENTIAL_PEPPER_SECRET",
    "CREDENTIAL_PEPPER_SECRET_OLD",
    "GATEWAY_INTERNAL_SECRET",
  ] as const;
  const saved = names.map((n) => process.env[n]);
  const set = (name: (typeof names)[number], value: string | undefined) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  set("CREDENTIAL_PEPPER_SECRET", env.current);
  set("CREDENTIAL_PEPPER_SECRET_OLD", env.old);
  set("GATEWAY_INTERNAL_SECRET", env.gateway);
  vi.resetModules();
  try {
    body(await import("./credentials"));
  } finally {
    names.forEach((n, i) => set(n, saved[i]));
    vi.resetModules();
  }
};

/** The hash a server whose only pepper secret is `source` would store. */
const storedUnder = (source: string, token: string): string =>
  hashWithPepper(token, derivePepper(source));

describe("the pepper source", () => {
  it("warns once at boot when the pepper is unset or short, and is silent at 32+", async () => {
    for (const [current, warns] of [
      [undefined, 1],
      ["", 1],
      ["c".repeat(31), 1],
      ["c".repeat(32), 0],
      [CURRENT, 0],
    ] as const) {
      await withPepperEnv({ current }, (fresh) => {
        const lines: string[] = [];
        fresh.warnIfCredentialHashingOff({ warn: (m) => lines.push(m) });
        expect(lines.length, `current=${String(current?.length)}`).toBe(warns);
        for (const line of lines) {
          expect(line).toContain("CREDENTIAL_PEPPER_SECRET");
          expect(line).toContain("head -c 32 /dev/urandom | base64");
          // Never the value, never its length.
          if (current) expect(line).not.toContain(current);
          expect(line).not.toMatch(/\b31\b/);
        }
      });
    }
  });
  it("fails closed when CREDENTIAL_PEPPER_SECRET is not set", async () => {
    await withPepperEnv(
      { gateway: "a-gateway-secret-that-is-long-enough-0123" },
      (fresh) => {
        expect(fresh.canHashCredentials()).toBe(false);
        expect(() => fresh.makeCredential("key")).toThrow(
          "Credential hashing needs its pepper secret set.",
        );
      },
    );
  });

  it("refuses a 31-character value and takes a 48-character one", async () => {
    await withPepperEnv({ current: "a".repeat(31) }, (fresh) => {
      expect(fresh.canHashCredentials()).toBe(false);
      expect(fresh.pepperCandidates()).toEqual([]);
      expect(() => fresh.hashCredential("oc_key_x")).toThrow(
        "Credential hashing needs its pepper secret set.",
      );
    });
    await withPepperEnv({ current: "b".repeat(48) }, (fresh) => {
      expect(fresh.canHashCredentials()).toBe(true);
      expect(fresh.hashCredential("oc_key_x")).toBe(
        storedUnder("b".repeat(48), "oc_key_x"),
      );
    });
  });

  it("an old value without a current one is not enough", async () => {
    await withPepperEnv({ old: OLD }, (fresh) => {
      expect(fresh.canHashCredentials()).toBe(false);
      expect(fresh.pepperCandidates()).toEqual([]);
      expect(verifies(fresh, "oc_key_x", storedUnder(OLD, "oc_key_x"))).toBe(
        false,
      );
    });
  });
});

describe("rotation (old values)", () => {
  const token =
    "oc_key_abcdefgh2345_0El6XFXwsUFD8J2vGxsaboW7rZYnQRBP5d9erwRwd29";

  it("verifies under the current value, under an old one, and not under a value in neither", async () => {
    await withPepperEnv({ current: CURRENT, old: OLD }, (fresh) => {
      expect(verifies(fresh, token, storedUnder(CURRENT, token))).toBe(true);
      expect(fresh.matchCredential(token, storedUnder(CURRENT, token))).toBe(
        "current",
      );
      expect(verifies(fresh, token, storedUnder(OLD, token))).toBe(true);
      expect(fresh.matchCredential(token, storedUnder(OLD, token))).toBe("old");
      expect(verifies(fresh, token, storedUnder(OTHER, token))).toBe(false);
      expect(
        fresh.matchCredential(token, storedUnder(OTHER, token)),
      ).toBeNull();
    });
  });

  it("always hashes new values with the current one", async () => {
    await withPepperEnv(
      { current: CURRENT, old: `${OLD},${OTHER}` },
      (fresh) => {
        expect(fresh.hashCredential(token)).toBe(storedUnder(CURRENT, token));
        const made = fresh.makeCredential("key");
        expect(made.secretHash).toBe(storedUnder(CURRENT, made.token));
      },
    );
  });

  it("lists the candidates current first, then each old value once, in order", async () => {
    await withPepperEnv(
      {
        current: CURRENT,
        old: ` ${OLD} ,${"x".repeat(31)},,${OTHER},${OLD},${CURRENT}`,
      },
      (fresh) => {
        expect(fresh.pepperCandidates().map((k) => k.toString("hex"))).toEqual(
          [CURRENT, OLD, OTHER].map((s) => derivePepper(s).toString("hex")),
        );
        expect(fresh.credentialHashCandidates(token)).toEqual(
          [CURRENT, OLD, OTHER].map((s) => storedUnder(s, token)),
        );
      },
    );
  });

  it("changing GATEWAY_INTERNAL_SECRET alone changes no hash", async () => {
    let first = "";
    await withPepperEnv(
      { current: CURRENT, gateway: "gateway-one-0123456789abcdefghijklmn" },
      (fresh) => {
        first = fresh.hashCredential(token);
      },
    );
    await withPepperEnv(
      { current: CURRENT, gateway: "gateway-two-0123456789abcdefghijklmn" },
      (fresh) => {
        expect(fresh.hashCredential(token)).toBe(first);
        expect(verifies(fresh, token, first)).toBe(true);
      },
    );
  });
});

describe("makeCredential", () => {
  it.each(["key", "agentSession", "authKey"] as const)("makes a %s", (kind) => {
    const c = makeCredential(kind);
    expect(c.token.startsWith(CREDENTIAL_PREFIXES[kind])).toBe(true);
    expect(c.tokenId).toMatch(/^[a-z2-7]{12}$/);
    expect(c.token).toBe(
      `${CREDENTIAL_PREFIXES[kind]}${c.tokenId}_${c.token.slice(-43)}`,
    );
    expect(c.secretHash).toMatch(/^[0-9a-f]{64}$/);
    expect(c.secretHash).not.toContain(c.token);
    expect(parseCredential(c.token)).toEqual({ kind, tokenId: c.tokenId });
    expect(verifies(here, c.token, c.secretHash)).toBe(true);
  });

  it("never repeats an id or a secret", () => {
    const made = Array.from({ length: 200 }, () =>
      makeCredential("agentSession"),
    );
    expect(new Set(made.map((c) => c.tokenId)).size).toBe(200);
    expect(new Set(made.map((c) => c.token)).size).toBe(200);
  });
});

describe("a tampered token or hash", () => {
  it("refuses a token with one character changed", () => {
    const c = makeCredential("key");
    const last = c.token.endsWith("A") ? "B" : "A";
    const tampered = `${c.token.slice(0, -1)}${last}`;
    expect(verifies(here, tampered, c.secretHash)).toBe(false);
    expect(verifies(here, c.token, c.secretHash)).toBe(true);
  });

  it("refuses a hash of another length", () => {
    const c = makeCredential("key");
    expect(verifies(here, c.token, c.secretHash.slice(1))).toBe(false);
    expect(hashesEqual("ab", "ab")).toBe(true);
    expect(hashesEqual("ab", "abc")).toBe(false);
  });
});

describe("parseCredential", () => {
  const secret = "a".repeat(43);
  // A valid id (12 characters of the base32 alphabet), in two parts.
  const id = ["abcdefgh", "2345"].join("");

  it("reads each new shape", () => {
    expect(parseCredential(`oc_key_${id}_${secret}`)).toEqual({
      kind: "key",
      tokenId: id,
    });
    expect(parseCredential(`oc_agent_${id}_${secret}`)?.kind).toBe(
      "agentSession",
    );
    expect(parseCredential(`oc_auth_${id}_${secret}`)).toEqual({
      kind: "authKey",
      tokenId: id,
    });
    // A prefix that is no longer made has no known shape.
    expect(parseCredential(`oc_connect_${id}_${secret}`)).toBeNull();
  });

  it("reads the old person keys as legacy", () => {
    expect(parseCredential(`oc_${"ab".repeat(32)}`)).toEqual({
      kind: "legacy",
      scope: "workspace",
    });
    expect(parseCredential(`oc_org_${"ab".repeat(32)}`)).toEqual({
      kind: "legacy",
      scope: "organization",
    });
  });

  it.each([
    "",
    "oc_",
    `aoc_${"ab".repeat(32)}`,
    `oc_key_ABCDEFGH2345_${secret}`,
    `oc_key_abcdefgh234_${secret}`,
    `oc_key_abcdefgh2345_${secret}x`,
    `oc_key_abcdefgh2345_${"a".repeat(42)}`,
    `oc_key_abcdefgh2345-${secret}`,
    `oc_other_abcdefgh2345_${secret}`,
    `oc_auth_abcdefgh234_${secret}`,
    `oc_authabcdefgh2345_${secret}`,
    `oc_auth_oc_key_abcdefgh2345_${secret}`,
    `oc_key_abcdefgh2345_${"!".repeat(43)}`,
    `oc_${"AB".repeat(32)}`,
    `oc_${"ab".repeat(31)}`,
    ` oc_key_abcdefgh2345_${secret}`,
  ])("refuses %j", (token) => {
    expect(parseCredential(token)).toBeNull();
  });
});
