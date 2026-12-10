import type { z } from "zod";
import type {
  accessRequestSchema,
  answerAccessBodySchema,
} from "@onecli/api/lib/openapi/access-requests";
import { v2Page, v2Patch, type V2Page } from "./v2-client";

/**
 * `/v2/access-requests`, the person's side: what agent sessions asked for
 * on the vaults the person can use (one more service, or more time), and
 * the answer. Asking is the session's own call, with its token: no screen
 * makes it.
 */
export type AccessRequest = z.infer<typeof accessRequestSchema>;
export type AccessRequestStatus = AccessRequest["status"];
export type AnswerAccess = z.input<typeof answerAccessBodySchema>;

/** The page size the lists ask for: the API's own default. */
export const ACCESS_REQUESTS_PAGE_SIZE = 50;

export interface AccessRequestListQuery {
  /** Only requests on this vault. Null: every vault the person can use. */
  vaultId?: string | null;
  /** Only what this session asked for. */
  sessionId?: string | null;
  /** Unset: every state, answered or not. */
  status?: AccessRequestStatus | null;
  cursor?: string | null;
}

const requestUrl = (id: string) => `/access-requests/${encodeURIComponent(id)}`;

/** One page of requests, newest first. */
export const list = ({
  vaultId,
  sessionId,
  status,
  cursor,
}: AccessRequestListQuery): Promise<V2Page<AccessRequest>> =>
  v2Page<AccessRequest>("/access-requests", {
    vault: vaultId || undefined,
    session: sessionId || undefined,
    status: status || undefined,
    cursor: cursor || undefined,
    limit: String(ACCESS_REQUESTS_PAGE_SIZE),
  });

/** Allow or deny, once: an answered or expired request is a 409. */
export const answer = (
  id: string,
  body: AnswerAccess,
): Promise<AccessRequest> => v2Patch<AccessRequest>(requestUrl(id), body);
