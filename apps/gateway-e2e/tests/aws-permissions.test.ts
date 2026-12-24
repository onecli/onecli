import { describe, expect } from "vitest";

import { chooseTools } from "../src/fixtures.js";
import { isLookupTimeout } from "../src/lookup-retry.js";
import { throughProxy } from "../src/proxy.js";
import { scenario } from "../src/scenario.js";

/**
 * AWS per-tool permissions at the WIRE, through the real binary.
 *
 * Scope, deliberately: **refusal paths only.** A refused request is answered by
 * the gateway and never leaves the host, so these scenarios can name real AWS
 * hostnames safely. The admission side is NOT tested here: proving "the permission
 * admits `s3.amazonaws.com`" over the wire would mean actually forwarding to
 * AWS, and a test suite must not depend on (or generate) real egress. Admission
 * is pinned exhaustively at the matcher layer instead, on both ports and from
 * one shared table of endpoint shapes observed from live SDK traffic:
 * `packages/api/src/apps/app-permissions/aws-endpoint-coverage.test.ts` and
 * `catalog.rs::aws_tool_rules_cover_real_endpoint_shapes`.
 *
 * What this file adds that those cannot: the security-critical NEGATIVES
 * surviving the whole request path — proxy → policy engine → response — rather
 * than the matcher in isolation. AWS is a multi-host-family app, so a tool rule
 * must never fold into the shared `*.amazonaws.com` credential zone; these are
 * the two ways that could go wrong.
 */
describe("aws per-tool permissions (wire-level refusals)", () => {
  /**
   * Only s3_read_objects allowed: every other tool at never, and the
   * service's own row at never, which is what refuses an AWS service the
   * catalog has no tool for.
   */
  const s3ReadOnly = chooseTools("aws-role", {
    allow: ["s3_read_objects"],
    otherReads: "never",
    otherWrites: "never",
  });

  scenario(
    "an S3 permission does not reach the separate s3tables service",
    async (cx) => {
      // `s3tables` is its own AWS service with its own IAM actions, and is
      // exactly what a tempting `s3*.amazonaws.com` glob would have swallowed.
      // No catalog tool names this host, so the refusal can only come from the
      // service's own row at never.
      await cx.seed({
        appConnections: [{ provider: "aws-role" }],
        ...s3ReadOnly,
      });
      const gw = await cx.startGateway();

      const res = await throughProxy(gw.origin, {
        url: "http://s3tables.us-east-1.amazonaws.com/buckets",
        token: cx.ids.sessionToken,
      });

      expect(res.status).toBe(403);
      expect(res.json()).toMatchObject({
        error: "blocked_by_policy",
        rule_name: "Permission",
      });
    },
  );

  scenario(
    "an S3 permission does not carry across to a sibling AWS service",
    async (cx) => {
      // The credential is injected across the whole `*.amazonaws.com` zone, so
      // "allowed on the account" must not mean "allowed on every service of it".
      await cx.seed({
        appConnections: [{ provider: "aws-role" }],
        ...s3ReadOnly,
      });
      const gw = await cx.startGateway();

      const res = await throughProxy(gw.origin, {
        url: "http://iam.amazonaws.com/?Action=ListRoles",
        token: cx.ids.sessionToken,
      });

      expect(res.status).toBe(403);
      // An `Action` in the query is the query protocol, so the refusal is in
      // the XML its clients read. The header names the code in every shape.
      expect(res.header("x-onecli-error")).toBe("blocked_by_policy");
      expect(res.body).toContain(
        "<ErrorResponse><Error><Type>Sender</Type><Code>blocked_by_policy</Code><Message>",
      );
    },
  );

  scenario(
    "a look-alike registrable domain receives no AWS credential",
    async (cx) => {
      // `s3.us-east-1.amazonaws.com.evil.test` ends with an attacker-registrable
      // suffix. The assertion is about CREDENTIAL REACH, not the status code:
      // the host is outside the provider's injection zone, so neither permission row
      // matches and the request is forwarded UNCREDENTIALED (it then fails to
      // resolve). Blocking arbitrary egress is a separate control — the
      // deny-default carve keys on "injected + non-LLM" — so what this pins is
      // the property that matters here: an AWS permission never splices an AWS
      // credential onto a look-alike domain.
      await cx.seed({
        appConnections: [{ provider: "aws-role" }],
        ...s3ReadOnly,
      });
      const gw = await cx.startGateway();

      // The host does not exist, so the request never leaves the gateway, in
      // one of exactly two ways. Either the lookup fails and the gateway
      // answers 502 upstream_unreachable, or the resolver does not answer
      // within the gateway's 5 s and it refuses with 504
      // destination_lookup_timeout. Any other answer means the request went
      // somewhere, and fails here.
      const outcome = await throughProxy(gw.origin, {
        url: "http://s3.us-east-1.amazonaws.com.evil.test/key",
        token: cx.ids.sessionToken,
      }).then(
        (res) => {
          if (isLookupTimeout(res)) return "lookup timed out";
          return res.status === 502 &&
            res.body.includes('"upstream_unreachable"')
            ? "unreachable"
            : `answered ${String(res.status)}`;
        },
        () => "dropped",
      );
      expect(["unreachable", "lookup timed out"]).toContain(outcome);

      // The proof: the gateway logged the attempt with no injection. Wait for
      // the line rather than reading `logs()` straight away, as the refusal
      // can outrun the log flush.
      await gw.waitForLog("HTTP_PROXY");
      const logs = gw.logs();
      expect(logs).toContain("s3.us-east-1.amazonaws.com.evil.test");
      expect(logs).toMatch(/"injection_count":0/);
    },
  );

  scenario(
    "an unlisted service's delete sent as a GET is blocked, not a read",
    async (cx) => {
      // AWS query-protocol services run any Action sent as a GET, deletes
      // included, so a GET is no safe "read" here. The default customization
      // (Never on both catch-alls) refuses it; the API refuses to save
      // "Other reads: Always allow" for AWS at all (the permission service's tests).
      await cx.seed({
        appConnections: [{ provider: "aws-role" }],
        ...s3ReadOnly,
      });
      const gw = await cx.startGateway();

      const res = await throughProxy(gw.origin, {
        url: "http://sqs.us-east-1.amazonaws.com/?Action=DeleteQueue&QueueUrl=https%3A%2F%2Fsqs.us-east-1.amazonaws.com%2F123456789012%2Fe2e",
        token: cx.ids.sessionToken,
      });

      expect(res.status).toBe(403);
      // The query protocol's XML carries the code and the words only, so
      // the rule's name is not in it.
      expect(res.header("x-onecli-error")).toBe("blocked_by_policy");
      expect(res.body).toContain(
        "<ErrorResponse><Error><Type>Sender</Type><Code>blocked_by_policy</Code><Message>",
      );
    },
  );
});
