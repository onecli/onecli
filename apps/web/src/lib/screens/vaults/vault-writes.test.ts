import { describe, expect, it } from "vitest";
import { V2ApiError } from "@/lib/api/v2-client";
import { vaultNameBodySchema } from "@onecli/api/lib/openapi/vaults";
import { deleteVaultWarning } from "./delete-vault-dialog";
import {
  VAULT_NAME_HINT,
  vaultNameProblem,
  vaultWriteProblem,
} from "./vault-writes";

const refusal = (
  status: number,
  message = "from the api",
  issue: string | null = null,
) =>
  new V2ApiError({
    status,
    code: null,
    message,
    details: issue ? [{ field: "id", issue, message }] : [],
    requestId: "req-1",
  });

describe("the vault name rule", () => {
  const NAMES = [
    "",
    " ",
    "a",
    " a ",
    "ab",
    "  ab  ",
    "--",
    "-a",
    "!!",
    "é1",
    "éé",
    "x".repeat(50),
    "x".repeat(51),
    ` ${"x".repeat(50)} `,
    "Staging 2",
  ];

  // The field's check and the API's are one rule: a name the field passes
  // is never refused for its shape, and one it stops would have been.
  it.each(NAMES)("agrees with the API's own schema for %j", (name) => {
    const api = vaultNameBodySchema.safeParse({ name }).success;
    expect(vaultNameProblem(name) === null).toBe(api);
  });

  it("says what is wrong, as a sentence", () => {
    expect(vaultNameProblem("a")).toBe(
      "Use at least 2 characters for the name.",
    );
    expect(vaultNameProblem("x".repeat(51))).toBe(
      "Use 50 characters or fewer for the name.",
    );
    expect(vaultNameProblem("--")).toBe("Use at least one letter or number.");
  });
});

describe("what a refused vault write says", () => {
  it("explains the refusals the routes name, without a request id", () => {
    expect(
      vaultWriteProblem(refusal(409, "from the api", "last_vault"), "delete"),
    ).toEqual({
      message:
        "This is the organization's last vault, so it cannot be deleted.",
      requestId: null,
    });
    // The issue names the refusal, not the status: a 409 without it is a
    // failure the screen cannot explain.
    expect(vaultWriteProblem(refusal(409), "delete")).toEqual({
      message: "Could not delete the vault. Nothing changed. Try again.",
      requestId: "req-1",
    });
    for (const write of [
      "create",
      "rename",
      "delete",
      "set-image",
      "remove-image",
    ] as const) {
      expect(vaultWriteProblem(refusal(403), write).message).toBe(
        "You don't have permission to manage this vault.",
      );
      expect(vaultWriteProblem(refusal(404), write).message).toBe(
        "This vault no longer exists.",
      );
    }
    // Two vaults may share a name, so a 409 on a rename is not about the
    // name: no free handle could be given just then, and trying again helps.
    expect(vaultWriteProblem(refusal(409), "rename")).toEqual({
      message:
        "Could not rename the vault just now. Nothing changed. Try again.",
      requestId: null,
    });
    expect(vaultWriteProblem(refusal(409), "rename").message).not.toMatch(
      /has this name|slug|workspace/i,
    );
    expect(vaultWriteProblem(refusal(422), "create").message).toBe(
      `That name cannot be used. Use ${VAULT_NAME_HINT}`,
    );
  });

  it("says why an image the browser could not check was refused", () => {
    const refusedImage = (issue: string) =>
      new V2ApiError({
        status: 422,
        code: "validation_failed",
        message: "from the api",
        details: [{ field: "body", issue, message: "from the api" }],
        requestId: "req-1",
      });
    expect(vaultWriteProblem(refusedImage("too_large"), "set-image")).toEqual({
      message: "Use an image of at most 1 MB.",
      requestId: null,
    });
    for (const issue of ["unsupported_format", "empty"]) {
      expect(vaultWriteProblem(refusedImage(issue), "set-image").message).toBe(
        "Use a PNG, JPEG, WebP, or GIF image.",
      );
    }
    expect(vaultWriteProblem(refusal(500), "remove-image")).toEqual({
      message: "Could not remove the image. Nothing changed. Try again.",
      requestId: "req-1",
    });
  });

  // The API's own words for a refusal ("slug") are not the page's: none of
  // that text may reach the person.
  it("never shows the API's own message", () => {
    for (const status of [400, 401, 403, 404, 409, 422, 429, 500, 503]) {
      for (const write of ["create", "rename", "delete"] as const) {
        expect(
          vaultWriteProblem(
            refusal(status, 'A vault with slug "x" already exists'),
            write,
          ).message,
        ).not.toMatch(/workspace|slug/i);
      }
    }
  });

  it("gives the request id only for a failure it cannot explain", () => {
    expect(vaultWriteProblem(refusal(500), "create")).toEqual({
      message: "Could not create the vault. Nothing changed. Try again.",
      requestId: "req-1",
    });
    // A 400 on a rename and a 409 on a create are not refusals those
    // routes name.
    expect(vaultWriteProblem(refusal(400), "rename").requestId).toBe("req-1");
    expect(vaultWriteProblem(refusal(409), "create").message).toBe(
      "Could not create the vault. Nothing changed. Try again.",
    );
    expect(vaultWriteProblem(new TypeError("offline"), "delete")).toEqual({
      message: "Could not delete the vault. Nothing changed. Try again.",
      requestId: null,
    });
  });
});

describe("what deleting a vault warns of", () => {
  it("counts services and agent sessions in the singular and the plural", () => {
    expect(deleteVaultWarning({ serviceCount: 3, sessionCount: 2 })).toBe(
      "Its 3 services are deleted with it, and its 2 agent sessions end. This cannot be undone.",
    );
    expect(deleteVaultWarning({ serviceCount: 1, sessionCount: 1 })).toBe(
      "Its 1 service is deleted with it, and its 1 agent session ends. This cannot be undone.",
    );
  });

  it("leaves out what the vault does not have", () => {
    expect(deleteVaultWarning({ serviceCount: 2, sessionCount: 0 })).toBe(
      "Its 2 services are deleted with it. This cannot be undone.",
    );
    expect(deleteVaultWarning({ serviceCount: 0, sessionCount: 1 })).toBe(
      "Its 1 agent session ends. This cannot be undone.",
    );
    expect(deleteVaultWarning({ serviceCount: 0, sessionCount: 0 })).toBe(
      "It has no services and no agent sessions. This cannot be undone.",
    );
  });
});
