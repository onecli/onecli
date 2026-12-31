import { afterEach, describe, expect, it, vi } from "vitest";
import {
  extractKeyId,
  extractKeyOwner,
  extractLabel,
} from "../lib/connection-display";
import { aws } from "./aws";

// A second made-up key id, in parts for the same reason as the secret below.
const OTHER_KEY_ID = ["AKIA", "I44QH8DHBEXAMPL1"].join("");

// In parts, so the file holds no key-shaped literal.
const SECRET = ["wJalrXUtnFEMI", "K7MDENG", "bPxRfiCYEXAMPLEKEY"].join("/");

const connect = async (accessKeyId: string) => {
  const m = aws.connectionMethod;
  if (m.type !== "credentials_import") throw new Error("shape changed");
  return m.exchangeCredentials({
    accessKeyId,
    secretAccessKey: SECRET,
    region: "us-east-1",
  });
};

const xml = (status: number, body: string) => new Response(body, { status });
const identity = (arn: string) =>
  xml(
    200,
    `<GetCallerIdentityResponse><GetCallerIdentityResult><Arn>${arn}</Arn><UserId>AIDAEXAMPLE</UserId><Account>123456789012</Account></GetCallerIdentityResult></GetCallerIdentityResponse>`,
  );
const tags = (key: string, value: string) =>
  xml(
    200,
    `<ListUserTagsResponse><ListUserTagsResult><Tags><member><Key>${key}</Key><Value>${value}</Value></member></Tags></ListUserTagsResult></ListUserTagsResponse>`,
  );
const refused = (code: string) =>
  xml(
    403,
    `<ErrorResponse><Error><Type>Sender</Type><Code>${code}</Code><Message>No.</Message></Error></ErrorResponse>`,
  );
const USER = "arn:aws:iam::123456789012:user/dana";
const reportStarted = () =>
  xml(
    200,
    "<GenerateServiceLastAccessedDetailsResponse><GenerateServiceLastAccessedDetailsResult><JobId>examplef-1305-c245-eba4-71fe298bcda7</JobId></GenerateServiceLastAccessedDetailsResult></GenerateServiceLastAccessedDetailsResponse>",
  );
/** IAM's report: the services the user's policies allow. */
const report = (...namespaces: string[]) =>
  xml(
    200,
    `<GetServiceLastAccessedDetailsResponse><GetServiceLastAccessedDetailsResult><IsTruncated>false</IsTruncated><JobStatus>COMPLETED</JobStatus><ServicesLastAccessed>${namespaces
      .map(
        (namespace) =>
          `<member><ServiceName>A service</ServiceName><ServiceNamespace>${namespace}</ServiceNamespace><TotalAuthenticatedEntities>0</TotalAuthenticatedEntities></member>`,
      )
      .join(
        "",
      )}</ServicesLastAccessed></GetServiceLastAccessedDetailsResult></GetServiceLastAccessedDetailsResponse>`,
  );

/** AWS answers each call in turn. */
const awsAnswers = (...answers: Response[]) => {
  const fetchMock = vi.fn();
  for (const answer of answers) fetchMock.mockResolvedValueOnce(answer);
  fetchMock.mockRejectedValue(new Error("no more answers"));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
};

describe("aws", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("is named as the key was in AWS, when it was given a description there", async () => {
    awsAnswers(
      identity(USER),
      tags("AKIAIOSFODNN7EXAMPLE", "OneCLI production"),
    );
    const { metadata } = await connect("AKIAIOSFODNN7EXAMPLE");
    expect(extractLabel(metadata)).toBe("OneCLI production");
    expect(extractKeyOwner(metadata)).toEqual({
      account: "123456789012",
      user: "dana",
    });
  });

  it("is named after its IAM user when the key has no description, or may not read it", async () => {
    awsAnswers(identity(USER), refused("AccessDenied"));
    expect(extractLabel((await connect("AKIAIOSFODNN7EXAMPLE")).metadata)).toBe(
      "AWS · dana",
    );
    awsAnswers(identity(USER), tags(OTHER_KEY_ID, "Another key"));
    expect(extractLabel((await connect("AKIAIOSFODNN7EXAMPLE")).metadata)).toBe(
      "AWS · dana",
    );
  });

  it("refuses a key AWS does not accept, and says what to check", async () => {
    awsAnswers(refused("InvalidClientTokenId"));
    await expect(connect("AKIAIOSFODNN7EXAMPLE")).rejects.toThrow(
      /AWS rejected this key\. Check the Access Key ID.*GovCloud or China account, set its region/,
    );
    awsAnswers(refused("SignatureDoesNotMatch"));
    const wrongSecret = await connect("AKIAIOSFODNN7EXAMPLE").catch(
      (e: unknown) => e,
    );
    expect(wrongSecret).toBeInstanceOf(Error);
    expect((wrongSecret as Error).message).toMatch(
      /Secret Access Key does not match/,
    );
    // No refusal quotes the key.
    expect((wrongSecret as Error).message).not.toContain(SECRET);
    expect((wrongSecret as Error).message).not.toContain(
      "AKIAIOSFODNN7EXAMPLE",
    );
  });

  it("still connects, named after the app, when AWS cannot be asked", async () => {
    awsAnswers();
    const { metadata, credentials } = await connect("AKIAIOSFODNN7EXAMPLE");
    expect(extractLabel(metadata)).toBe("AWS");
    expect(extractKeyOwner(metadata)).toEqual({ account: null, user: null });
    expect(credentials).toMatchObject({ type: "aws_iam", region: "us-east-1" });
  });

  it("is never named after its key id, and keeps the secret out of its metadata", async () => {
    awsAnswers(identity(USER), refused("AccessDenied"));
    const { metadata } = await connect("AKIAIOSFODNN7EXAMPLE");
    expect(extractLabel(metadata)).not.toContain("AKIA");
    expect(JSON.stringify(metadata)).not.toContain(SECRET);
  });

  it("records the access key id, for the form to start from on a reconnect, and never the secret", async () => {
    awsAnswers();
    const m = aws.connectionMethod;
    if (m.type !== "credentials_import") throw new Error("shape changed");
    const { metadata } = await connect("AKIAIOSFODNN7EXAMPLE");
    expect(metadata).toMatchObject({
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      region: "us-east-1",
    });
    // Each field the form starts from is recorded, and none is a secret.
    const prefilled = m.fields.filter((f) => f.prefill);
    expect(prefilled.map((f) => f.name)).toEqual(["accessKeyId", "region"]);
    for (const field of prefilled) {
      expect(field.secret).not.toBe(true);
      expect(metadata).toHaveProperty(field.name);
    }
    expect(
      m.fields.find((f) => f.name === "secretAccessKey")?.prefill,
    ).not.toBe(true);
  });

  it("records which key it holds, masked, to tell two keys apart", async () => {
    awsAnswers();
    const first = await connect("AKIAIOSFODNN7EXAMPLE");
    awsAnswers();
    const second = await connect(OTHER_KEY_ID);
    expect(extractKeyId(first.metadata)).toBe("AKIA...MPLE");
    expect(extractKeyId(second.metadata)).toBe("AKIA...MPL1");
  });

  it("uses us-east-1 when no region is given", async () => {
    awsAnswers();
    const m = aws.connectionMethod;
    if (m.type !== "credentials_import") throw new Error("shape changed");
    const { credentials, metadata } = await m.exchangeCredentials({
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: SECRET,
      region: "  ",
    });
    expect(credentials).toMatchObject({ region: "us-east-1" });
    expect(metadata).toMatchObject({ region: "us-east-1" });
    // The form keeps it under Advanced, already filled.
    expect(m.fields.find((f) => f.name === "region")).toMatchObject({
      optional: true,
      defaultValue: "us-east-1",
    });
  });

  it("takes a key pasted with white space around it, and keeps none of it", async () => {
    awsAnswers();
    const m = aws.connectionMethod;
    if (m.type !== "credentials_import") throw new Error("shape changed");
    const { credentials, metadata } = await m.exchangeCredentials({
      accessKeyId: " AKIAIOSFODNN7EXAMPLE\n",
      secretAccessKey: `${SECRET}\n`,
    });
    expect(credentials).toMatchObject({
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: SECRET,
    });
    expect(metadata).toMatchObject({ accessKeyId: "AKIAIOSFODNN7EXAMPLE" });
  });

  it("asks AWS nothing for a key of the wrong shape", async () => {
    const fetchMock = awsAnswers();
    await expect(connect("not-a-key")).rejects.toThrow(/Access Key ID format/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // What the key may do is its IAM user's, set in AWS. When the key may
  // read that, the connection keeps which of the app's services it is
  // allowed, and the dashboard lists only their tools.
  describe("which services the key is allowed", () => {
    it("keeps the services IAM says the key's user is allowed", async () => {
      const fetchMock = awsAnswers(
        identity(USER),
        refused("AccessDenied"),
        reportStarted(),
        // Kinesis is allowed too: the app has no tool for it.
        report("kinesis", "lambda", "s3"),
      );
      const { scopes } = await connect("AKIAIOSFODNN7EXAMPLE");
      expect(scopes).toEqual([
        "AWS IAM Credentials",
        "aws:checked",
        "aws:s3",
        "aws:lambda",
      ]);
      // Asked about the key's own user, and nothing else.
      const asked = String(fetchMock.mock.calls[2]?.[1]?.body);
      expect(asked).toContain("Action=GenerateServiceLastAccessedDetails");
      expect(asked).toContain(`Arn=${encodeURIComponent(USER)}`);
      for (const [, init] of fetchMock.mock.calls)
        expect(JSON.stringify(init)).not.toContain(SECRET);
    });

    it("keeps that it asked, for a key whose user is allowed nothing", async () => {
      awsAnswers(
        identity(USER),
        refused("AccessDenied"),
        reportStarted(),
        report(),
      );
      expect((await connect("AKIAIOSFODNN7EXAMPLE")).scopes).toEqual([
        "AWS IAM Credentials",
        "aws:checked",
      ]);
    });

    it("keeps nothing when the key may not read its own permissions", async () => {
      awsAnswers(
        identity(USER),
        refused("AccessDenied"),
        refused("AccessDenied"),
      );
      expect((await connect("AKIAIOSFODNN7EXAMPLE")).scopes).toEqual([
        "AWS IAM Credentials",
      ]);
    });

    it("keeps nothing when the report does not come", async () => {
      awsAnswers(identity(USER), refused("AccessDenied"), reportStarted());
      expect((await connect("AKIAIOSFODNN7EXAMPLE")).scopes).toEqual([
        "AWS IAM Credentials",
      ]);
    });

    // The refresh: the key is the stored one, and its permissions may have
    // changed in AWS since it was given.
    describe("read again for a stored key", () => {
      const readGrant = (credentials: Record<string, unknown>) => {
        const m = aws.connectionMethod;
        if (m.type !== "credentials_import" || !m.grant)
          throw new Error("shape changed");
        return m.grant.read(credentials);
      };
      const STORED = {
        type: "aws_iam",
        accessKeyId: "AKIAIOSFODNN7EXAMPLE",
        secretAccessKey: SECRET,
        region: "us-east-1",
      };

      it("answers the services the key's user is allowed now", async () => {
        const fetchMock = awsAnswers(
          identity(USER),
          refused("AccessDenied"),
          reportStarted(),
          report("lambda", "s3"),
        );
        const grant = await readGrant(STORED);
        expect(grant).toEqual([
          "AWS IAM Credentials",
          "aws:checked",
          "aws:s3",
          "aws:lambda",
        ]);
        // Nothing of the key is in what it answers or sends in the clear.
        expect(JSON.stringify(grant)).not.toContain(SECRET);
        for (const [, init] of fetchMock.mock.calls)
          expect(JSON.stringify(init)).not.toContain(SECRET);
      });

      it("answers nothing when AWS does not say, so what is kept stays", async () => {
        // The key may not read its own permissions.
        awsAnswers(
          identity(USER),
          refused("AccessDenied"),
          refused("AccessDenied"),
        );
        expect(await readGrant(STORED)).toBeNull();
        // AWS cannot be reached.
        awsAnswers();
        expect(await readGrant(STORED)).toBeNull();
        // The key is no longer good.
        awsAnswers(refused("InvalidClientTokenId"));
        expect(await readGrant(STORED)).toBeNull();
      });

      it("asks nothing with credentials that are not a key", async () => {
        const fetchMock = awsAnswers();
        expect(await readGrant({ type: "aws_iam" })).toBeNull();
        expect(
          await readGrant({ accessKeyId: 1, secretAccessKey: SECRET }),
        ).toBeNull();
        expect(fetchMock).not.toHaveBeenCalled();
      });

      it("says a root key is checked for nothing: it is allowed everything", async () => {
        const fetchMock = awsAnswers(
          identity("arn:aws:iam::123456789012:root"),
        );
        expect(await readGrant(STORED)).toEqual(["AWS IAM Credentials"]);
        expect(fetchMock).toHaveBeenCalledTimes(1);
      });
    });

    it("does not ask for a root key, which is allowed everything", async () => {
      const fetchMock = awsAnswers(
        identity("arn:aws:iam::123456789012:root"),
        reportStarted(),
        report("s3"),
      );
      expect((await connect("AKIAIOSFODNN7EXAMPLE")).scopes).toEqual([
        "AWS IAM Credentials",
      ]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });
});
