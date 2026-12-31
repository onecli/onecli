import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  SOURCE_PROVIDER_IDS,
  SOURCE_REF_MAX_BYTES,
  isValidSourceRef,
  sourceInputSchema,
} from "./source-ref";

/**
 * The API and the gateway read references by one grammar. The vectors are
 * the gateway's own (`source_ref_vectors.json`, which its tests read too),
 * so the two can never drift apart: a reference the API keeps is one the
 * gateway will read, and one the gateway refuses never reaches it.
 */

const vector = z.object({
  provider: z.enum(SOURCE_PROVIDER_IDS),
  ref: z.string(),
});

const vectors = z
  .object({
    valid: z.array(vector),
    invalid: z.array(vector.extend({ why: z.string() })),
  })
  .parse(
    JSON.parse(
      readFileSync(
        fileURLToPath(
          new URL(
            "../../../../apps/gateway/crates/external-source/src/source_ref_vectors.json",
            import.meta.url,
          ),
        ),
        "utf8",
      ),
    ),
  );

describe("source references, the gateway's vectors", () => {
  it("has vectors for both providers", () => {
    for (const provider of SOURCE_PROVIDER_IDS) {
      expect(vectors.valid.some((v) => v.provider === provider)).toBe(true);
      expect(vectors.invalid.some((v) => v.provider === provider)).toBe(true);
    }
  });

  it.each(vectors.valid)("keeps $provider $ref", ({ provider, ref }) => {
    expect(isValidSourceRef(provider, ref)).toBe(true);
    expect(sourceInputSchema.safeParse({ provider, ref }).success).toBe(true);
  });

  it.each(vectors.invalid)(
    "refuses $provider $ref ($why)",
    ({ provider, ref }) => {
      expect(isValidSourceRef(provider, ref)).toBe(false);
    },
  );

  it("refuses a reference past the byte limit, counted in UTF-8", () => {
    const segment = "é".repeat(200);
    const ref = `op://${segment}/${segment}/${segment}`;
    expect(Buffer.byteLength(ref)).toBeGreaterThan(SOURCE_REF_MAX_BYTES);
    expect(isValidSourceRef("onepassword", ref)).toBe(false);
  });

  it("a bad reference fails on ref, with an example and not the reference", () => {
    const ref = "op://only/two-PLANTED";
    const parsed = sourceInputSchema.safeParse({
      provider: "onepassword",
      ref,
    });
    expect(parsed.success).toBe(false);
    const issue = parsed.error?.issues[0];
    expect(issue?.path).toEqual(["ref"]);
    expect(issue?.message).toContain("op://");
    expect(issue?.message).not.toContain("PLANTED");
  });

  const labelOf = (label: unknown) => {
    const parsed = sourceInputSchema.safeParse({
      provider: "bitwarden",
      ref: "bw://0f8c2a1e-6b1d-4a6e-9f3c-1d2e3f4a5b6c",
      label,
    });
    return parsed.success ? { kept: parsed.data.label } : "refused";
  };

  it("a label keeps up to 4 names, trimmed, and leaves empty ones out", () => {
    expect(labelOf(["  Stripe  ", "password"])).toEqual({
      kept: ["Stripe", "password"],
    });
    expect(labelOf([" ", "password", ""])).toEqual({ kept: ["password"] });
    expect(labelOf([])).toEqual({ kept: undefined });
    expect(labelOf([" "])).toEqual({ kept: undefined });
    expect(labelOf(["a", "b", "c", "d", "e"])).toBe("refused");
  });

  it("a long name is cut to 200 characters, not refused", () => {
    // As long as a source's entry name may be: what a picker copies.
    expect(labelOf(["x".repeat(512)])).toEqual({
      kept: [`${"x".repeat(199)}…`],
    });
    expect(labelOf(["x".repeat(200)])).toEqual({ kept: ["x".repeat(200)] });
    // Cut by character, never inside one: 256 keys are 512 UTF-16 units,
    // inside the input limit however it counts.
    const keys = labelOf(["🔑".repeat(256)]);
    const cut = typeof keys === "string" ? "" : (keys.kept?.[0] ?? "");
    expect(Array.from(cut)).toHaveLength(200);
    expect(cut.endsWith("🔑…")).toBe(true);
    expect(labelOf(["x".repeat(513)])).toBe("refused");
  });
});
