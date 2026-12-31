import type {
  AgentSession,
  AgentSessionSummary,
} from "@/lib/api/v2-agent-sessions";

/**
 * Test data only: one live agent session, as the API answers it. A test names only what it is about.
 */
export const aSessionSummary = (
  over: Partial<AgentSessionSummary> = {},
): AgentSessionSummary => ({
  id: "s1",
  name: "qa-7f3a",
  vaultId: "v1",
  vault: { id: "v1", name: "Engineering", logoUrl: null, color: "navy" },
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
    mcpApp: null,
  },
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
  serviceCount: 2,
  requestCount: 0,
  requestCountCapped: false,
  createdAt: "2026-11-01T10:00:00.000Z",
  expiresAt: null,
  endedAt: null,
  lastUsedAt: null,
  ...over,
});

export const aSession = (over: Partial<AgentSession> = {}): AgentSession => ({
  ...aSessionSummary(),
  ...over,
});
