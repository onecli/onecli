import type { RuleSpec } from "./fixtures.js";
import { throughProxy, type ProxyRequestOptions } from "./proxy.js";
import type { Cx } from "./scenario.js";
import type {
  RecordedRequest,
  StubResponse,
  StubUpstream,
} from "./upstream.js";

/**
 * A scenario's Anthropic keys, and the answers that move a request along
 * the chain of them (see `tests/llm-key-chain.test.ts`).
 */

export type Plan = "subscription" | "api_key";

export interface KeySpec {
  readonly value: string;
  readonly plan: Plan;
  /** Whether its person allowed it over plain http. Default true: the
   *  stubs are plain http. */
  readonly allowPlainHttp?: boolean;
}

/** The seeded id of the `index`th key. */
export const idOf = (cx: Cx, index: number) =>
  `${cx.ids.vault}-sec-${String(index)}`;

/**
 * Seeds the keys in this order (ids `-sec-0`, `-sec-1`, ...), marks the
 * subscriptions as OAuth sign-ins, and allows every one unless `permitAll`
 * is false (the caller then sets permissions through the API). `rules` go
 * before the allows.
 */
export const seedKeys = async (
  cx: Cx,
  keys: readonly KeySpec[],
  options: { permitAll?: boolean; rules?: ReadonlyArray<RuleSpec> } = {},
) => {
  const permitAll = options.permitAll ?? true;
  await cx.seed({
    ...(permitAll ? { permitAll: true } : { withApiKey: true }),
    ...(options.rules === undefined ? {} : { rules: options.rules }),
    secrets: keys.map((k) => ({
      type: "anthropic" as const,
      hostPattern: "127.0.0.1",
      value: k.value,
      ...(k.allowPlainHttp === undefined
        ? {}
        : { allowPlainHttp: k.allowPlainHttp }),
    })),
  });
  for (const [i, k] of keys.entries()) {
    await cx.db.prisma.secret.update({
      where: { id: idOf(cx, i) },
      data: {
        metadata: { authMode: k.plan === "subscription" ? "oauth" : "api-key" },
      },
    });
  }
};

/** The credential a request carried: a bearer token or an API key. */
export const credentialOf = (req: RecordedRequest): string | undefined => {
  const bearer = req.header("authorization");
  if (bearer?.startsWith("Bearer ")) return bearer.slice("Bearer ".length);
  return req.header("x-api-key");
};

/** Which key each upstream call carried, in order. */
export const credentials = (upstream: {
  requests(): readonly RecordedRequest[];
}) => upstream.requests().map(credentialOf);

export const OK: StubResponse = { status: 200, body: '{"ok":true}' };

/** The window of a subscription is used up until `resetSecs` from now. */
export const windowUsedUp = (resetSecs: number): StubResponse => ({
  status: 429,
  headers: {
    "anthropic-ratelimit-unified-status": "rejected",
    "anthropic-ratelimit-unified-reset": String(
      Math.floor(Date.now() / 1000) + resetSecs,
    ),
  },
  body: '{"type":"error","error":{"type":"rate_limit_error","message":"window used up"}}',
});

export const revoked: StubResponse = {
  status: 401,
  body: '{"type":"error","error":{"type":"authentication_error","message":"invalid token"}}',
};

/** Answers each request by its credential, `OK` for any not listed. */
export const answerByKey = (
  upstream: StubUpstream,
  answers: Readonly<Record<string, StubResponse>>,
) => {
  upstream.respondBy((req) => {
    const cred = credentialOf(req);
    return (cred === undefined ? undefined : answers[cred]) ?? OK;
  });
};

/** One request that names no key, as an agent with a placeholder sends it. */
export const modelCall = (
  cx: Cx,
  url: string,
  extra: { headers?: Record<string, string>; user?: string } = {},
): ProxyRequestOptions => ({
  url,
  method: "POST",
  token: cx.ids.sessionToken,
  ...(extra.user === undefined ? {} : { user: extra.user }),
  headers: { "x-api-key": "placeholder", ...extra.headers },
  body: '{"model":"claude","messages":[]}',
});

/** Sends one [`modelCall`] through the gateway. */
export const send = (
  gwOrigin: string,
  cx: Cx,
  url: string,
  extra: { headers?: Record<string, string>; user?: string } = {},
) => throughProxy(gwOrigin, modelCall(cx, url, extra));
