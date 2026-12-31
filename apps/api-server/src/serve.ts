import { Server } from "node:http";
import { serve } from "@hono/node-server";
import {
  assertSecretCrypto,
  warnIfCredentialHashingOff,
  warnIfInternalSecretTooShort,
} from "@onecli/api";
import {
  formatOriginsBanner,
  resolveOriginsFromEnv,
} from "@onecli/api/lib/public-origins";
import { startIdempotencyCleanup } from "@onecli/api/lib/openapi/idempotency";
import { buildCapability } from "@onecli/api/lib/build-capabilities";
import { assertOneSessionSecret } from "@onecli/api/lib/session-secret";
import { startAgentSessionRetention } from "@onecli/api/services/agent-session-retention-service";
import { startSignupRetention } from "@onecli/api/services/agent-signup-retention-service";
import { startCliSignInCleanup } from "@onecli/api/services/cli-auth-service";
import { startMcpAuthorizationCleanup } from "@onecli/api/services/mcp-authorization-service";
import { startServiceRetention } from "@onecli/api/services/service-retention-service";
import { apiHooks, startJobs } from "@private/server";
import { createServerApp } from "./app";
import { logger } from "./logger";

/** Boot the api-server. */
export const serveApiServer = (): void => {
  // Stored secrets need a key: SECRET_ENCRYPTION_KEY, or an envelope backend
  // this build carries. Without either, refuse now instead of failing on the
  // first secret. The gateway makes the same check when it starts.
  assertSecretCrypto(apiHooks);
  // Person keys need their own pepper secret. Without it, warn once and keep
  // serving: keys fail closed, everything else works.
  warnIfCredentialHashingOff(logger);
  // A GATEWAY_INTERNAL_SECRET that is set but too short leaves the gateway's
  // door shut. Warn once, so the operator can see why flushes go the old way.
  warnIfInternalSecretTooShort(logger);

  const app = createServerApp();
  // The self-hosted sign-in signs sessions with one secret (BETTER_AUTH_SECRET,
  // or AUTH_SECRET), the value the gateway checks them with. A
  // BETTER_AUTH_SECRETS list would make the library sign with another key:
  // refuse it now, by name, before the first sign-in fails. After
  // createServerApp, which installs the build's answers.
  if (buildCapability("localSignIn")) assertOneSessionSecret();
  const port = Number(process.env.PORT || 10256);

  // The one boot-time report of every address this deployment advertises,
  // each value tagged with where it came from. A misconfigured
  // ONECLI_EXTERNAL_URL throws here — at boot, with the fix in the message —
  // rather than surfacing as broken links at request time.
  const origins = resolveOriginsFromEnv();
  for (const line of formatOriginsBanner(origins)) logger.info(line);
  for (const warning of origins.warnings) logger.warn(warning);

  const server = serve({ fetch: app.fetch, port }, (info) => {
    // The BOUND port, not the requested one: with PORT=0 the OS picks it, and
    // a test harness reads it from this line.
    logger.info(
      { port: info.port },
      `api-server listening on port ${String(info.port)}`,
    );
  });

  // The build's background jobs, if it has any.
  startJobs();
  // Nightly: delete /v2 idempotency keys older than 24 hours.
  startIdempotencyCleanup();
  // Daily: destroy vault services deleted more than 30 days ago.
  startServiceRetention();
  // Daily: delete agent sessions that ended or ran out more than 30 days
  // ago.
  startAgentSessionRetention();
  // Hourly: delete the unclaimed accounts of agent sign-ups whose 7 days
  // are over, and claimed sign-ups kept their 30 days.
  startSignupRetention();
  // Every 10 minutes: revoke the device key of a confirmed `onecli login`
  // nobody picked up, and delete sign-ins whose code ended an hour ago.
  startCliSignInCleanup();
  // Hourly: delete chat app sign-ins over MCP whose time is over.
  startMcpAuthorizationCleanup();

  // Must exceed a fronting load balancer's idle timeout (commonly 60–65s) or it
  // reuses connections Node has already closed → sporadic 502s.
  if (server instanceof Server) {
    server.keepAliveTimeout = 70000;
    server.headersTimeout = 71000;
  }
};
