import { afterEach, describe, expect, it, vi } from "vitest";
import {
  initPolicyShapeCheck,
  onpremPolicyValidator,
} from "./policy-onprem-validator";

// The onprem edition's default policy validator: no plan gate, and the
// resource-limit check comes from the build (`ApiHooks.policyShapeCheck`).
// A build without one refuses every policy it would have to check, so a
// resource limit is never stored unchecked. Deliberately db-free: the check
// must never need an org lookup. The real shape check is private code with
// its own tests.

afterEach(() => initPolicyShapeCheck(null));

describe("onpremPolicyValidator.validate", () => {
  it("without a shape check from the build, refuses with 422", async () => {
    await expect(
      onpremPolicyValidator.validate("org-1", "github-app", null, {
        repositories: ["acme/api"],
      }),
    ).rejects.toMatchObject({ code: "UNPROCESSABLE" });
  });

  it("hands the provider, metadata and policy to the build's shape check", async () => {
    const check = vi.fn(async () => {});
    initPolicyShapeCheck(check);
    const metadata = { repos: ["acme/api"] };
    const policy = { repositories: ["acme/api"] };
    await expect(
      onpremPolicyValidator.validate("org-1", "github-app", metadata, policy),
    ).resolves.toBeUndefined();
    expect(check).toHaveBeenCalledWith("github-app", metadata, policy);
  });

  it("passes the shape check's refusal through unchanged", async () => {
    const refusal = new Error("acme/other is not on the installation");
    initPolicyShapeCheck(async () => {
      throw refusal;
    });
    await expect(
      onpremPolicyValidator.validate("org-1", "github-app", null, {
        repositories: ["acme/other"],
      }),
    ).rejects.toBe(refusal);
  });
});

describe("onpremPolicyValidator.validateTargets", () => {
  it("is absent — all providers are allowed (the one-catalog gateway enforces them)", () => {
    // Absent = permissive per the PolicyValidator contract; a cloud-only
    // provider in an app target is no longer rejected on onprem.
    expect(onpremPolicyValidator.validateTargets).toBeUndefined();
  });
});
