import { describe, expect } from "vitest";

import { seedWorld } from "../src/fixtures.js";
import { startForwardProxy, type ForwardProxy } from "../src/forward-proxy.js";
import { newTestIds } from "../src/ids.js";
import { throughProxy } from "../src/proxy.js";
import { scenario, type Cx } from "../src/scenario.js";
import type { StubUpstream } from "../src/upstream.js";

/**
 * An assumed AWS role's temporary credentials belong to the caller AWS
 * checked, through the real binary.
 *
 * The gateway keeps what STS answered for an hour. A cache keyed by the
 * role alone would serve a second organization that stored the same role
 * ARN the first one's credentials, and its own external id (the value the
 * role's trust policy checks) would never reach AWS.
 *
 * Hermetic. STS is a stub on loopback: the AWS SDK the gateway uses reads
 * its endpoint from `AWS_ENDPOINT_URL_STS`, so no seam was added for this.
 * The signed request to `*.amazonaws.com` goes to a local forward proxy,
 * where its `Authorization` header shows which access key signed it. The
 * role, the external ids and the keys are made up.
 */

const ROLE_ARN = "arn:aws:iam::000000000000:role/e2e-shared-role";
const S3_URL = "http://s3.us-east-1.amazonaws.com/e2e-bucket/key";

/** What STS answers one AssumeRole with: credentials numbered `n`. */
const stsAnswer = (n: number) => ({
  status: 200,
  headers: { "content-type": "text/xml" },
  body: `<AssumeRoleResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/">
  <AssumeRoleResult>
    <Credentials>
      <AccessKeyId>ASIAE2ECALL${String(n)}</AccessKeyId>
      <SecretAccessKey>e2e-secret-${String(n)}</SecretAccessKey>
      <SessionToken>e2e-session-token-${String(n)}</SessionToken>
      <Expiration>2099-01-01T00:00:00Z</Expiration>
    </Credentials>
    <AssumedRoleUser>
      <AssumedRoleId>AROAE2E:onecli</AssumedRoleId>
      <Arn>arn:aws:sts::000000000000:assumed-role/e2e-shared-role/onecli</Arn>
    </AssumedRoleUser>
  </AssumeRoleResult>
  <ResponseMetadata><RequestId>e2e-${String(n)}</RequestId></ResponseMetadata>
</AssumeRoleResponse>`,
});

/** The AssumeRole calls STS received, as their form fields. */
const assumeRoleCalls = (sts: StubUpstream): URLSearchParams[] =>
  sts
    .requests()
    .map((request) => new URLSearchParams(request.body))
    .filter((form) => form.get("Action") === "AssumeRole");

/** The access key a forwarded request was signed with. */
const signingKey = (authorization: string | undefined): string | undefined =>
  authorization?.match(/Credential=([^/]+)\//)?.[1];

interface Rig {
  readonly sts: StubUpstream;
  readonly aws: ForwardProxy;
  /** One S3 read as `token`, with STS ready to answer as call `n`. */
  read(
    token: string,
    n: number,
    headers?: Readonly<Record<string, string>>,
  ): Promise<{ status: number; signedWith: string | undefined }>;
}

const startRig = async (cx: Cx): Promise<Rig> => {
  const sts = await cx.upstream();
  const aws = await startForwardProxy();
  const gw = await cx.startGateway({
    env: {
      HTTP_PROXY: aws.url,
      HTTPS_PROXY: aws.url,
      NO_PROXY: "127.0.0.1",
      AWS_ENDPOINT_URL_STS: `http://${sts.authority}`,
      // The gateway's own identity, the one that calls AssumeRole. Made up,
      // and fixed here so the SDK never reads this machine's AWS files.
      AWS_ACCESS_KEY_ID: "AKIAE2EGATEWAY",
      AWS_SECRET_ACCESS_KEY: "e2e-gateway-secret",
      AWS_CONFIG_FILE: "/dev/null",
      AWS_SHARED_CREDENTIALS_FILE: "/dev/null",
      AWS_EC2_METADATA_DISABLED: "true",
    },
  });
  return {
    sts,
    aws,
    read: async (token, n, headers) => {
      sts.respond(stsAnswer(n));
      const before = aws.requests().length;
      const res = await throughProxy(gw.origin, {
        url: S3_URL,
        token,
        timeoutMs: 30_000,
        ...(headers ? { headers } : {}),
      });
      return {
        status: res.status,
        signedWith: signingKey(aws.requests()[before]?.header("authorization")),
      };
    },
  };
};

const roleConnection = (externalId: string) => ({
  permitAll: true,
  appConnections: [
    {
      provider: "aws-role",
      credentials: { roleArn: ROLE_ARN, externalId, region: "us-east-1" },
    },
  ],
});

describe("an assumed AWS role's credentials", () => {
  scenario(
    "two organizations that store the same role each assume it with their own external id",
    async (cx) => {
      const other = newTestIds();
      await cx.seed(roleConnection("e2e-external-id-first"));
      await seedWorld(
        cx.db.prisma,
        other,
        roleConnection("e2e-external-id-second"),
      );
      const rig = await startRig(cx);
      try {
        const first = await rig.read(cx.ids.sessionToken, 1);
        const second = await rig.read(other.sessionToken, 2);

        expect(first.status).toBe(200);
        expect(second.status).toBe(200);
        // Each organization caused its own AssumeRole, with its own id.
        const calls = assumeRoleCalls(rig.sts);
        expect(calls.map((form) => form.get("RoleArn"))).toEqual([
          ROLE_ARN,
          ROLE_ARN,
        ]);
        expect(calls.map((form) => form.get("ExternalId"))).toEqual([
          "e2e-external-id-first",
          "e2e-external-id-second",
        ]);
        // The role session is named for the session, from the gateway's own
        // record of who is calling.
        expect(calls.map((form) => form.get("RoleSessionName"))).toEqual([
          `onecli-${cx.ids.session}`.slice(0, 39),
          `onecli-${other.session}`.slice(0, 39),
        ]);
        // And each request was signed with the credentials its own call got.
        expect(first.signedWith).toBe("ASIAE2ECALL1");
        expect(second.signedWith).toBe("ASIAE2ECALL2");
      } finally {
        await rig.aws.close();
      }
    },
  );

  scenario(
    "a session's second call inside the hour is served from the cache",
    async (cx) => {
      await cx.seed(roleConnection("e2e-external-id-first"));
      const rig = await startRig(cx);
      try {
        const first = await rig.read(cx.ids.sessionToken, 1);
        const again = await rig.read(cx.ids.sessionToken, 2);

        expect(first.status).toBe(200);
        expect(again.status).toBe(200);
        expect(assumeRoleCalls(rig.sts)).toHaveLength(1);
        expect(first.signedWith).toBe("ASIAE2ECALL1");
        expect(again.signedWith).toBe("ASIAE2ECALL1");
      } finally {
        await rig.aws.close();
      }
    },
  );

  scenario(
    "a role, an external id or a policy the agent sends in a header never reaches STS",
    async (cx) => {
      // The gateway carries a stored credential's fields to its signing step
      // in `x-onecli-aws-*` headers. An agent that sends the same names must
      // not choose the role, the id AWS checks or a session policy.
      await cx.seed(roleConnection("e2e-external-id-first"));
      const rig = await startRig(cx);
      try {
        const read = await rig.read(cx.ids.sessionToken, 1, {
          "x-onecli-aws-role-arn": "arn:aws:iam::111111111111:role/other",
          "x-onecli-aws-external-id": "chosen-by-the-agent",
          "x-onecli-aws-session-policy": '{"Version":"2012-10-17"}',
        });

        expect(read.status).toBe(200);
        const calls = assumeRoleCalls(rig.sts);
        expect(calls).toHaveLength(1);
        expect(calls[0]?.get("RoleArn")).toBe(ROLE_ARN);
        expect(calls[0]?.get("ExternalId")).toBe("e2e-external-id-first");
        expect(calls[0]?.get("Policy")).toBeNull();
        expect(calls[0]?.get("RoleSessionName")).toBe(
          `onecli-${cx.ids.session}`.slice(0, 39),
        );
        // None of the gateway's own headers went on to AWS.
        const forwarded = rig.aws.requests()[0]?.headers ?? {};
        expect(
          Object.keys(forwarded).filter((name) =>
            name.startsWith("x-onecli-aws-"),
          ),
        ).toEqual([]);
      } finally {
        await rig.aws.close();
      }
    },
  );
});
