import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  buildTrustedOrigins,
  normalizeOrigin,
  resolveOriginsFromEnv,
  trustedBrowserOrigin,
} from "./public-origins";

/**
 * The trusted-origin vectors, shared with the gateway
 * (`apps/gateway/crates/context/src/origins.rs` runs the same file). The API
 * answers credentialed CORS and sign-in for these origins, and the gateway
 * answers CORS for exactly the same ones, so a browser that may sign in is
 * one that may call either.
 */
const VECTORS = fileURLToPath(
  new URL("./trusted-origins-vectors.json", import.meta.url),
);

const ENV_KEYS = [
  "ONECLI_EXTERNAL_URL",
  "APP_URL",
  "NEXT_PUBLIC_APP_URL",
  "API_URL",
  "NEXT_PUBLIC_API_URL",
  "ONECLI_APP_PORT",
  "ONECLI_TRUSTED_ORIGINS",
] as const;

const vectorsSchema = z.object({
  cases: z.array(
    z.object({
      name: z.string(),
      env: z.partialRecord(z.enum(ENV_KEYS), z.string()),
      trusted: z.array(z.string()),
      refused: z.array(z.string()).min(1),
    }),
  ),
});

const { cases } = vectorsSchema.parse(
  JSON.parse(readFileSync(VECTORS, "utf8")),
);

const saved = Object.fromEntries(
  ENV_KEYS.map((key) => [key, process.env[key]]),
);

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = saved[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("trusted-origin vectors (shared with the gateway)", () => {
  it.each(cases)("$name", ({ env, trusted, refused }) => {
    for (const key of ENV_KEYS) delete process.env[key];
    Object.assign(process.env, env);

    for (const origin of trusted) {
      expect(trustedBrowserOrigin(origin), origin).toBe(origin);
    }
    for (const origin of refused) {
      expect(trustedBrowserOrigin(origin), origin).toBeUndefined();
    }
    // The whole set, as the gateway checks it: every entry a browser can
    // match (a plain origin, as a request's Origin always is) is listed.
    const { origins } = buildTrustedOrigins(
      resolveOriginsFromEnv(),
      process.env.ONECLI_TRUSTED_ORIGINS,
    );
    expect(
      origins.filter((origin) => normalizeOrigin(origin) === origin).sort(),
    ).toEqual([...trusted].sort());
  });
});
