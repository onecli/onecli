import type { Hono } from "hono";
import type { ApiEnv } from "../../types";
import { createV2App } from "./app";
import type { V2AppOptions } from "./app";
import { v2NotFound } from "./route";
import { API_V2_PREFIX } from "../api-surface";

/**
 * Mounts the `/v2` app on the API's root router, beside `/v1`. The last two
 * lines answer any other `/v2` path with the `/v2` 404 shape, so a host's own
 * 404 (the `/v1` shape) never answers for `/v2`.
 */
export const mountV2 = (root: Hono<ApiEnv>, options?: V2AppOptions) => {
  const v2 = createV2App(options);
  root.route(API_V2_PREFIX, v2);
  root.all(API_V2_PREFIX, v2NotFound);
  root.all(`${API_V2_PREFIX}/*`, v2NotFound);
  return v2;
};
