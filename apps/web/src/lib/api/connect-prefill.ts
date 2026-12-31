import { z } from "zod";
import { vaultScope } from "./client";
import { inOrganization } from "./in-organization";
import { v2Get } from "./v2-client";

/** Whose connection it is: a vault's, or the organization's own. */
export type SavedFieldsScope =
  | { kind: "vault"; vaultId: string }
  | { kind: "organization"; organizationId: string };

export interface SavedFieldsRequest {
  connectionId: string;
  scope: SavedFieldsScope;
  signal?: AbortSignal;
}

/** The form cannot be saved until this is answered, so the wait is short. */
const READ_TIMEOUT_MS = 8_000;

const answerSchema = z.object({ fields: z.record(z.string(), z.string()) });

/**
 * What a connection already holds for the fields its form may start from
 * on a reconnect (an AWS access key id, its region). The API answers those
 * fields alone, for this one connection, and never a secret.
 *
 * The scope is named in the call: this runs in the connect window, whose
 * address carries it in the query string, where `apiFetch` does not look
 * (see `aws-external-id.ts`). A failure, or no answer in time, throws, so
 * the form can say that it shows defaults and not what the connection holds.
 */
export const readSavedFields = async ({
  connectionId,
  scope,
  signal,
}: SavedFieldsRequest): Promise<Record<string, string>> => {
  const id = encodeURIComponent(connectionId);
  const timeout = AbortSignal.timeout(READ_TIMEOUT_MS);
  const bounded = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const answer =
    scope.kind === "organization"
      ? await v2Get<unknown>(`/org/connections/${id}/connect-fields`, {
          signal: bounded,
          ...inOrganization(scope.organizationId),
        })
      : await v2Get<unknown>(`/services/${id}/connect-fields`, {
          signal: bounded,
          ...vaultScope(scope.vaultId),
        });
  return answerSchema.parse(answer).fields;
};
