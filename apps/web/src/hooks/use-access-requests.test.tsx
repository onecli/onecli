// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AccessRequest, AnswerAccess } from "@/lib/api/v2-access-requests";
import { anAccessRequest } from "@/lib/screens/sessions/session-fixtures";
import { queryKeysFor } from "@/lib/api/keys";
import { setupClient, staleAfter } from "@/test/stale-after";

// Rendered without `ApiScopeProvider`: the keys of a page naming no scope.
const KEYS = queryKeysFor({}).v2;

const api = vi.hoisted(() => ({
  answer: vi.fn<(id: string, body: AnswerAccess) => Promise<AccessRequest>>(),
}));
vi.mock("@/lib/api/v2-access-requests", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-access-requests")>()),
  ...api,
}));

const { useAnswerAccessRequest } = await import("./use-access-requests");
const { V2ApiError } = await import("@/lib/api/v2-client");

afterEach(() => {
  api.answer.mockReset();
});

describe("answering an access request: what it makes stale", () => {
  // Allowing changes what a session may use, so the session reads follow.
  // The dashboard does not tell the gateway: the API does.
  it.each([
    ["allowed", () => api.answer.mockResolvedValue(anAccessRequest())],
    [
      "answered by someone first (409)",
      () =>
        api.answer.mockRejectedValue(
          new V2ApiError({
            status: 409,
            code: null,
            message: "no",
            details: [],
            requestId: null,
          }),
        ),
    ],
  ])(
    "%s: what waits and the session reads, and nothing else",
    async (_name, arrange) => {
      arrange();
      const { client, wrapper } = setupClient();
      const { result } = renderHook(() => useAnswerAccessRequest(), {
        wrapper,
      });
      const stale = await staleAfter(client, KEYS, () =>
        result.current.mutateAsync({
          request: { id: "r1" },
          answer: { decision: "allow", serviceId: "svc1" },
        }),
      );
      expect(stale).toEqual([
        "access requests",
        "session s1",
        "sessions lists",
      ]);
      expect(api.answer).toHaveBeenCalledWith("r1", {
        decision: "allow",
        serviceId: "svc1",
      });
    },
  );
});
