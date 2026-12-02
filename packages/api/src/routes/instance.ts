import { Hono } from "hono";
import {
  buildCapability,
  dashboardCapabilities,
} from "../lib/build-capabilities";
import { resolveOriginsFromEnv } from "../lib/public-origins";
import { instanceEgressRoutes } from "./instance-egress";

/**
 * Instance metadata — the browser's only source of runtime truth the client
 * bundle cannot know: the edition and whether this build has its added
 * features are known only to the server, while everything `NEXT_PUBLIC_*` is baked at build time
 * into prebuilt self-host images. Unauthenticated by design, like `/health`:
 * it reveals deployment posture, never data.
 */
export const instanceRoutes = (version?: string) => {
  const app = new Hono();

  // The published egress addresses (routes/instance-egress.ts): posture like
  // everything else here, so it lives under /instance rather than at the
  // top level. 404 when this deployment publishes none.
  app.route("/egress", instanceEgressRoutes());

  app.get("/", (c) => {
    // Same posture-not-data rule as the rest of the body: these are the
    // addresses the deployment already advertises to every browser (the
    // layout injects two of them into each page), never internal ones.
    const origins = resolveOriginsFromEnv();
    return c.json({
      edition: buildCapability("reportedEdition"),
      // Whether this build has the features beside the shared API (the
      // build's own answer). The field name is kept for the dashboard.
      entitled: buildCapability("allFeaturesOn"),
      // What the dashboard shows and offers, named per behaviour. Booleans
      // only: no organization, person, plan or price.
      capabilities: dashboardCapabilities(),
      version: version ?? "unknown",
      // `external` IS the app origin (no duplicate `app` twin on the wire).
      // `mode` names the DERIVATION rule only — the explicit fields are
      // authoritative (cloud, for one, is https with split-host overrides:
      // mode says "proxy" while gateway is its own host, not external+/gw).
      origins: {
        external: origins.external,
        api: origins.api,
        gateway: origins.gateway,
        mode: origins.mode,
      },
    });
  });

  return app;
};
