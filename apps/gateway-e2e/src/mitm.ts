import { readFileSync } from "node:fs";

import { ProxyAgent, request } from "undici";

import { flattenHeaders, makeResponse, type HttpResponse } from "./http.js";
import { proxyAuthHeader } from "./proxy.js";

/**
 * Drive the gateway's MITM path the way an agent actually does.
 *
 * `CONNECT` to open a tunnel, then a TLS handshake *inside* it against a
 * certificate the gateway mints on the fly and signs with its own CA. Trusting
 * that CA is the whole point: it is what lets the gateway see, enforce on and
 * inject into traffic the client believes is end-to-end encrypted.
 *
 * `requestTls.ca` REPLACES Node's default root set rather than adding to it, so
 * the gateway's CA is the client's only root of trust — a forged certificate
 * from anything BUT the gateway fails the handshake.
 */
export interface MitmRequestOptions {
  /** `127.0.0.1:<port>` of the upstream to tunnel to. */
  readonly authority: string;
  readonly path: string;
  readonly method?: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Required: the gateway refuses an untokened CONNECT outright. */
  readonly token: string;
  /**
   * Proxy username sent with `token`. Defaults to `x`, which names nothing;
   * `service-<id>` names a service for every request of the tunnel.
   */
  readonly user?: string;
  /** The gateway's CA, from its data dir — the client's only root of trust. */
  readonly caPath: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
}

/**
 * One client and one tunnel of `token`, kept open between requests, so a
 * second request is answered inside the connection the first one opened.
 * The caller closes it.
 */
export const openTunnel = (
  gw: { readonly origin: string; readonly caPath: string },
  token: string,
  user?: string,
): ProxyAgent =>
  new ProxyAgent({
    uri: gw.origin,
    token: proxyAuthHeader(token, user),
    requestTls: { ca: readFileSync(gw.caPath, "utf8") },
  });

/** One `GET /v1/models` to `authority` on a tunnel that stays open. */
export const callOnTunnel = async (tunnel: ProxyAgent, authority: string) => {
  const res = await request(`https://${authority}/v1/models`, {
    dispatcher: tunnel,
  });
  return {
    status: res.statusCode,
    headers: res.headers,
    body: await res.body.text(),
  };
};

export const throughMitm = async (
  gatewayOrigin: string,
  options: MitmRequestOptions,
): Promise<HttpResponse> => {
  const agent = openTunnel(
    { origin: gatewayOrigin, caPath: options.caPath },
    options.token,
    options.user,
  );

  try {
    const res = await request(`https://${options.authority}${options.path}`, {
      dispatcher: agent,
      method: options.method ?? "GET",
      ...(options.headers === undefined
        ? {}
        : { headers: { ...options.headers } }),
      ...(options.body === undefined ? {} : { body: options.body }),
    });
    return makeResponse(
      res.statusCode,
      flattenHeaders(res.headers),
      await res.body.text(),
    );
  } finally {
    await agent.close();
  }
};
