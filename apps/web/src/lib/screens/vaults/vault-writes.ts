import { LOGO_NOT_RASTER, LOGO_TOO_LARGE } from "@onecli/api/lib/raster-image";
import { V2ApiError } from "@/lib/api/v2-client";

/**
 * The name rule of `POST` and `PATCH /v2/vaults`, checked before the call
 * so the person is told in the field: 2 to 50 characters after trimming,
 * with at least one letter or number. The API checks again and decides.
 */
export const VAULT_NAME_MIN = 2;
export const VAULT_NAME_MAX = 50;
export const VAULT_NAME_HINT =
  "2 to 50 characters, with at least one letter or number.";

/** What is wrong with `name`, as a sentence, or null when it may be sent. */
export const vaultNameProblem = (name: string): string | null => {
  const trimmed = name.trim();
  if (trimmed.length < VAULT_NAME_MIN)
    return "Use at least 2 characters for the name.";
  if (trimmed.length > VAULT_NAME_MAX)
    return "Use 50 characters or fewer for the name.";
  if (!/[a-z0-9]/i.test(trimmed)) return "Use at least one letter or number.";
  return null;
};

export type VaultWrite =
  | "create"
  | "rename"
  | "delete"
  | "set-image"
  | "remove-image";

export interface VaultWriteProblem {
  message: string;
  /** To quote when asking for help. Only on a failure we cannot explain. */
  requestId: string | null;
}

const FAILED: Record<VaultWrite, string> = {
  create: "Could not create the vault. Nothing changed. Try again.",
  rename: "Could not rename the vault. Nothing changed. Try again.",
  delete: "Could not delete the vault. Nothing changed. Try again.",
  "set-image": "Could not change the image. Nothing changed. Try again.",
  "remove-image": "Could not remove the image. Nothing changed. Try again.",
};

/**
 * What to tell the person when a vault write is refused. The sentences are
 * written here, by status or by the issue the API names, and not copied from the API's message, which is
 * worded for API callers.
 */
export const vaultWriteProblem = (
  error: unknown,
  write: VaultWrite,
): VaultWriteProblem => {
  if (!(error instanceof V2ApiError))
    return { message: FAILED[write], requestId: null };
  const known = (message: string) => ({ message, requestId: null });
  // The API names this refusal in its details, whatever status carries it.
  if (
    write === "delete" &&
    error.details.some((detail) => detail.issue === "last_vault")
  )
    return known(
      "This is the organization's last vault, so it cannot be deleted.",
    );
  switch (error.status) {
    case 403:
      // A member who may use the vault and may not manage it.
      return known("You don't have permission to manage this vault.");
    case 404:
      return known("This vault no longer exists.");
    case 409:
      // Two vaults may share a name. A 409 on a rename now means only that
      // no free handle could be given to the vault just then.
      if (write === "rename")
        return known(
          "Could not rename the vault just now. Nothing changed. Try again.",
        );
      break;
    case 422:
      // The image the browser could not check: too big, or not an image.
      if (write === "set-image")
        return known(
          error.details.some((detail) => detail.issue === "too_large")
            ? LOGO_TOO_LARGE
            : LOGO_NOT_RASTER,
        );
      if (write === "create" || write === "rename")
        return known(`That name cannot be used. Use ${VAULT_NAME_HINT}`);
      break;
  }
  return { message: FAILED[write], requestId: error.requestId };
};
