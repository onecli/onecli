import type { AccessRequest } from "@/lib/api/v2-access-requests";
import type {
  AgentSession,
  AgentSessionSummary,
} from "@/lib/api/v2-agent-sessions";

/**
 * Test data only: one live agent session and one waiting access request,
 * as the API answers them. A test names only what it is about.
 */
export const aSessionSummary = (
  over: Partial<AgentSessionSummary> = {},
): AgentSessionSummary => ({
  id: "s1",
  name: "qa-7f3a",
  vaultId: "v1",
  vault: { id: "v1", name: "Engineering", logoUrl: null },
  kind: null,
  provider: null,
  runtime: null,
  status: "live",
  startedBy: {
    via: "dashboard",
    person: "Dana Levi",
    keyName: null,
    yourKey: null,
    identity: null,
  },
  serviceCount: 2,
  createdAt: "2026-11-01T10:00:00.000Z",
  expiresAt: null,
  endedAt: null,
  lastUsedAt: null,
  ...over,
});

export const aSession = (over: Partial<AgentSession> = {}): AgentSession => ({
  ...aSessionSummary(),
  services: [
    {
      id: "svc1",
      kind: "api_key",
      name: "Stripe test key",
      app: null,
      shared: false,
    },
    { id: "svc2", kind: "app", name: "GitHub", app: "github", shared: false },
  ],
  ...over,
});

export const anAccessRequest = (
  over: Partial<AccessRequest> = {},
): AccessRequest => ({
  id: "r1",
  vaultId: "v1",
  sessionId: "s1",
  sessionName: "qa-7f3a",
  kind: "service",
  service: { id: "svc2", name: "GitHub", kind: "app", app: "github" },
  wanted: "github",
  moreSeconds: null,
  reason: "To open the pull request.",
  status: "pending",
  url: "https://app.onecli.sh/v/v1?request=r1",
  createdAt: "2026-11-01T10:00:00.000Z",
  expiresAt: "2026-11-01T11:00:00.000Z",
  decidedAt: null,
  ...over,
});
