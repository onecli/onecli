import { hkdfSync } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

const load = async (env: Record<string, string>) => {
  vi.resetModules();
  vi.stubEnv("OAUTH_STATE_SECRET", env.OAUTH_STATE_SECRET ?? "");
  vi.stubEnv("SECRET_ENCRYPTION_KEY", env.SECRET_ENCRYPTION_KEY ?? "");
  return (await import("./derived-key.js")).derivedKey;
};

const hkdf = (secret: string, label: string) =>
  Buffer.from(hkdfSync("sha256", secret, Buffer.alloc(0), label, 32));

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("derivedKey", () => {
  it("gives two labels two keys, and one label the same key each time", async () => {
    const derivedKey = await load({ OAUTH_STATE_SECRET: "state-secret" });
    const a = derivedKey("test/a", "A test");
    const b = derivedKey("test/b", "A test");
    expect(a).toHaveLength(32);
    expect(a.equals(b)).toBe(false);
    expect(derivedKey("test/a", "A test").equals(a)).toBe(true);
    expect(a.equals(hkdf("state-secret", "test/a"))).toBe(true);
  });

  it("reads the OAuth state secret first, else the secret encryption key", async () => {
    const both = await load({
      OAUTH_STATE_SECRET: "state-secret",
      SECRET_ENCRYPTION_KEY: "encryption-key",
    });
    expect(
      both("test/a", "A test").equals(hkdf("state-secret", "test/a")),
    ).toBe(true);
    const second = await load({ SECRET_ENCRYPTION_KEY: "encryption-key" });
    expect(
      second("test/a", "A test").equals(hkdf("encryption-key", "test/a")),
    ).toBe(true);
  });

  it("fails closed with neither secret, and says what could not be done", async () => {
    const derivedKey = await load({});
    expect(() => derivedKey("test/a", "A test")).toThrow(
      "A test needs OAUTH_STATE_SECRET or SECRET_ENCRYPTION_KEY.",
    );
  });

  it("the cursor's key is the one it always had, so a cursor in flight still reads", async () => {
    const derivedKey = await load({ OAUTH_STATE_SECRET: "state-secret" });
    expect(
      derivedKey("onecli/v2/cursor", "Cursor signing").equals(
        hkdf("state-secret", "onecli/v2/cursor"),
      ),
    ).toBe(true);
  });
});
