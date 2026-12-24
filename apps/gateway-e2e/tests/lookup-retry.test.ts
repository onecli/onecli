import { createServer } from "node:http";
import { describe, expect, test } from "vitest";

import { throughProxyReporting } from "../src/proxy.js";

/**
 * The harness's one retry, pinned against a scripted stand-in for the gateway
 * (no binary, no database, no network).
 *
 * A proxy request is sent once more when, and only when, the gateway answers
 * that its name lookup timed out. These tests hold both halves: the retry
 * happens for that exact answer, and for nothing that merely looks like it.
 * A retry on any other answer could hide a real failure.
 *
 * Retries are counted here, not in the run's log, so this file adds nothing
 * to the count the run prints at its end.
 */

interface Scripted {
  readonly status: number;
  /** The gateway's error code, which it sends in a header. */
  readonly code?: string;
  readonly body: string;
}

const LOOKUP_TIMEOUT: Scripted = {
  status: 504,
  code: "destination_lookup_timeout",
  body: JSON.stringify({
    error: "destination_lookup_timeout",
    message: "could not look up the host in time",
    host: "api.example.com",
  }),
};

interface Outcome {
  readonly status: number;
  readonly body: string;
  /** Requests the stand-in received. */
  readonly requests: number;
  /** Hosts the harness reported a retry for. */
  readonly retried: ReadonlyArray<string>;
}

/** Send one request to a stand-in that answers from `script` in order (the
 * last answer repeats). */
const sendTo = async (
  script: ReadonlyArray<Scripted>,
  url: string,
): Promise<Outcome> => {
  let requests = 0;
  const server = createServer((req, res) => {
    const answer = script[Math.min(requests, script.length - 1)];
    requests += 1;
    req.resume();
    req.on("end", () => {
      res.writeHead(answer?.status ?? 500, {
        "content-type": "application/json",
        ...(answer?.code === undefined
          ? {}
          : { "x-onecli-error": answer.code }),
      });
      res.end(answer?.body ?? "");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("the stand-in gateway did not bind a TCP port");
  }
  const retried: string[] = [];
  try {
    const res = await throughProxyReporting(
      `http://127.0.0.1:${String(address.port)}`,
      { url },
      (host) => retried.push(host),
    );
    return { status: res.status, body: res.body, requests, retried };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
};

describe("the harness retry on a name lookup timeout", () => {
  test("a lookup timeout is sent once more and the second answer is returned", async () => {
    const outcome = await sendTo(
      [LOOKUP_TIMEOUT, { status: 200, body: "{}" }],
      "http://api.example.com/a",
    );
    expect(outcome.status).toBe(200);
    expect(outcome.requests).toBe(2);
    expect(outcome.retried).toEqual(["api.example.com"]);
  });

  test("a lookup timeout in a service's own error format is sent once more too", async () => {
    const outcome = await sendTo(
      [
        {
          status: 200,
          code: "destination_lookup_timeout",
          body: JSON.stringify({
            ok: false,
            error: "destination_lookup_timeout",
          }),
        },
        { status: 200, body: "{}" },
      ],
      "http://slack.com/api/chat.postMessage",
    );
    expect(outcome.body).toBe("{}");
    expect(outcome.requests).toBe(2);
    expect(outcome.retried).toEqual(["slack.com"]);
  });

  test("a second lookup timeout is returned, never a third attempt", async () => {
    const outcome = await sendTo([LOOKUP_TIMEOUT], "http://api.example.com/a");
    expect(outcome.status).toBe(504);
    expect(outcome.body).toBe(LOOKUP_TIMEOUT.body);
    expect(outcome.requests).toBe(2);
    expect(outcome.retried).toEqual(["api.example.com"]);
  });

  test.each<[string, Scripted]>([
    [
      "another 504 (the upstream stalled)",
      {
        status: 504,
        code: "upstream_timeout",
        body: JSON.stringify({ error: "upstream_timeout" }),
      },
    ],
    [
      "the same answer, written by the service",
      { status: 504, body: LOOKUP_TIMEOUT.body },
    ],
    [
      "a 504 whose code only contains the name",
      {
        status: 504,
        code: "destination_lookup_timeout_x",
        body: JSON.stringify({ error: "destination_lookup_timeout_x" }),
      },
    ],
    [
      "a refused destination",
      {
        status: 403,
        code: "destination_not_allowed",
        body: JSON.stringify({ error: "destination_not_allowed" }),
      },
    ],
    ["a plain server error", { status: 500, body: "{}" }],
  ])("never retried: %s", async (_name, answer) => {
    const outcome = await sendTo([answer], "http://api.example.com/a");
    expect(outcome.status).toBe(answer.status);
    expect(outcome.body).toBe(answer.body);
    expect(outcome.requests).toBe(1);
    expect(outcome.retried).toEqual([]);
  });
});
