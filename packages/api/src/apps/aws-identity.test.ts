import { afterEach, describe, expect, it, vi } from "vitest";
import {
  awsEndpoints,
  iamUserOf,
  identifyAwsKey,
  keyDescriptionIn,
  signAwsRequest,
} from "./aws-identity";

// AWS's own Signature Version 4 test suite (aws-sig-v4-test-suite): its
// example key, 30 Aug 2015 12:36:00 UTC, region us-east-1, service
// "service". In parts, so the file holds no key-shaped literal.
const SUITE = {
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: ["wJalrXUtnFEMI", "K7MDENG+bPxRfiCYEXAMPLEKEY"].join("/"),
  region: "us-east-1",
  service: "service",
  host: "example.amazonaws.com",
  now: new Date("2015-08-30T12:36:00Z"),
};

describe("signAwsRequest", () => {
  it("signs the suite's plain GET as AWS does (get-vanilla)", async () => {
    const headers = await signAwsRequest({
      ...SUITE,
      method: "GET",
      body: "",
    });
    expect(headers["x-amz-date"]).toBe("20150830T123600Z");
    expect(headers.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31",
    );
  });

  it("signs the suite's form POST as AWS does (post-x-www-form-urlencoded)", async () => {
    const headers = await signAwsRequest({
      ...SUITE,
      method: "POST",
      body: "Param1=value1",
      contentType: "application/x-www-form-urlencoded",
    });
    expect(headers.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=ff11897932ad3f4e8b18135d722051e5ac45fc38421b1da7b9d196a0fe09473a",
    );
  });

  it("never puts the secret in a header", async () => {
    const headers = await signAwsRequest({
      ...SUITE,
      method: "GET",
      body: "",
    });
    expect(JSON.stringify(headers)).not.toContain(SUITE.secretAccessKey);
  });
});

describe("awsEndpoints", () => {
  it("asks a partition's always-on region, never one the account may not have enabled", () => {
    // Hong Kong is off until an account turns it on.
    expect(awsEndpoints("ap-east-1")).toEqual({
      sts: { host: "sts.us-east-1.amazonaws.com", region: "us-east-1" },
      iam: { host: "iam.amazonaws.com", region: "us-east-1" },
    });
    expect(awsEndpoints("cn-northwest-1")).toEqual({
      sts: { host: "sts.cn-north-1.amazonaws.com.cn", region: "cn-north-1" },
      iam: { host: "iam.cn-north-1.amazonaws.com.cn", region: "cn-north-1" },
    });
    expect(awsEndpoints("us-gov-east-1")).toEqual({
      sts: { host: "sts.us-gov-west-1.amazonaws.com", region: "us-gov-west-1" },
      iam: { host: "iam.us-gov.amazonaws.com", region: "us-gov-west-1" },
    });
  });
});

describe("iamUserOf", () => {
  it("names an IAM user, with or without a path, and the root", () => {
    expect(iamUserOf("arn:aws:iam::123456789012:user/dana")).toBe("dana");
    expect(iamUserOf("arn:aws:iam::123456789012:user/ops/bots/deploy")).toBe(
      "deploy",
    );
    expect(iamUserOf("arn:aws:iam::123456789012:root")).toBe("root");
  });

  it("names nobody for any other caller", () => {
    expect(
      iamUserOf("arn:aws:sts::123456789012:assumed-role/Admin/session"),
    ).toBeNull();
    expect(iamUserOf("not an arn")).toBeNull();
  });
});

const KEY_ID = "AKIAIOSFODNN7EXAMPLE";
const tagsXml = (members: [string, string][]) =>
  `<ListUserTagsResponse xmlns="https://iam.amazonaws.com/doc/2010-05-08/"><ListUserTagsResult><IsTruncated>false</IsTruncated><Tags>${members
    .map(
      ([key, value]) =>
        `<member><Key>${key}</Key><Value>${value}</Value></member>`,
    )
    .join("")}</Tags></ListUserTagsResult></ListUserTagsResponse>`;

describe("keyDescriptionIn", () => {
  it("reads the tag filed under the key's id, among the user's others", () => {
    const xml = tagsXml([
      ["team", "platform"],
      [KEY_ID, "OneCLI production"],
      ["AKIAI44QH8DHBEXAMPLE", "Old laptop"],
    ]);
    expect(keyDescriptionIn(xml, KEY_ID)).toBe("OneCLI production");
  });

  it("reads XML's escapes, and makes one clean line of it", () => {
    expect(
      keyDescriptionIn(
        tagsXml([[KEY_ID, " R&amp;D  &lt;prod&gt;\n key "]]),
        KEY_ID,
      ),
    ).toBe("R&D <prod> key");
    expect(
      keyDescriptionIn(tagsXml([[KEY_ID, "x".repeat(300)]]), KEY_ID),
    ).toHaveLength(100);
  });

  it("leaves no invisible character that would make it read as another name", () => {
    expect(
      keyDescriptionIn(
        tagsXml([[KEY_ID, "prod\u202Eyek\u202C \u200Bbackup"]]),
        KEY_ID,
      ),
    ).toBe("prod yek backup");
    expect(
      keyDescriptionIn(tagsXml([[KEY_ID, "\u200B\u2060"]]), KEY_ID),
    ).toBeNull();
  });

  it("is null with no tag for the key, or an empty one", () => {
    expect(
      keyDescriptionIn(tagsXml([["team", "platform"]]), KEY_ID),
    ).toBeNull();
    expect(keyDescriptionIn(tagsXml([[KEY_ID, "  "]]), KEY_ID)).toBeNull();
    expect(keyDescriptionIn("", KEY_ID)).toBeNull();
  });
});

const identityXml = (arn: string) =>
  `<GetCallerIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><GetCallerIdentityResult><Arn>${arn}</Arn><UserId>AIDAEXAMPLE</UserId><Account>123456789012</Account></GetCallerIdentityResult></GetCallerIdentityResponse>`;
const errorXml = (code: string, message = "No.") =>
  `<ErrorResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><Error><Type>Sender</Type><Code>${code}</Code><Message>${message}</Message></Error></ErrorResponse>`;
const xml = (status: number, body: string) => new Response(body, { status });

const SECRET = ["wJalrXUtnFEMI", "K7MDENG", "bPxRfiCYEXAMPLEKEY"].join("/");
const identify = (region = "us-east-1") =>
  identifyAwsKey({ accessKeyId: KEY_ID, secretAccessKey: SECRET }, region);

describe("identifyAwsKey", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("asks STS who the key is, then IAM for the key's description, signed and bounded", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        xml(200, identityXml("arn:aws:iam::123456789012:user/dana")),
      )
      .mockResolvedValueOnce(
        xml(200, tagsXml([[KEY_ID, "OneCLI production"]])),
      );
    vi.stubGlobal("fetch", fetchMock);
    expect(await identify("eu-west-2")).toEqual({
      status: "known",
      accountId: "123456789012",
      userName: "dana",
      userArn: "arn:aws:iam::123456789012:user/dana",
      description: "OneCLI production",
    });
    const [stsUrl, sts] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(stsUrl).toBe("https://sts.us-east-1.amazonaws.com/");
    expect(sts.method).toBe("POST");
    expect(sts.body).toBe("Action=GetCallerIdentity&Version=2011-06-15");
    expect(sts.signal).toBeInstanceOf(AbortSignal);
    // A redirect is never followed with a signed request.
    expect(sts.redirect).toBe("error");
    const stsHeaders = sts.headers as Record<string, string>;
    expect(stsHeaders.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/\d{8}\/us-east-1\/sts\/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=[0-9a-f]{64}$/,
    );
    const [iamUrl, iam] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(iamUrl).toBe("https://iam.amazonaws.com/");
    expect(iam.body).toBe(
      "Action=ListUserTags&Version=2010-05-08&UserName=dana",
    );
    expect((iam.headers as Record<string, string>).authorization).toContain(
      "/us-east-1/iam/aws4_request",
    );
    // The secret signs: it is in neither request.
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain(SECRET);
  });

  it("knows the key with no description when it may not read its user's tags", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          xml(200, identityXml("arn:aws:iam::123456789012:user/dana")),
        )
        .mockResolvedValueOnce(xml(403, errorXml("AccessDenied"))),
    );
    expect(await identify()).toEqual({
      status: "known",
      accountId: "123456789012",
      userName: "dana",
      userArn: "arn:aws:iam::123456789012:user/dana",
      description: null,
    });
  });

  it("asks IAM nothing for a root key: only an IAM user's key has a description", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        xml(200, identityXml("arn:aws:iam::123456789012:root")),
      );
    vi.stubGlobal("fetch", fetchMock);
    expect(await identify()).toMatchObject({
      status: "known",
      userName: "root",
      userArn: null,
      description: null,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps an IAM user's ARN, path and partition included, and no other caller's", async () => {
    const arnOf = async (arn: string) => {
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockResolvedValueOnce(xml(200, identityXml(arn)))
          .mockResolvedValueOnce(xml(403, errorXml("AccessDenied"))),
      );
      return (await identify()) as { userArn?: string | null };
    };
    for (const arn of [
      "arn:aws:iam::123456789012:user/ops/bots/dana",
      "arn:aws-cn:iam::123456789012:user/dana",
      "arn:aws-us-gov:iam::123456789012:user/dana",
    ])
      expect((await arnOf(arn)).userArn).toBe(arn);
    for (const arn of [
      "arn:aws:sts::123456789012:assumed-role/Admin/session",
      "arn:aws:sts::123456789012:federated-user/dana",
      "arn:aws:iam::123456789012:user/dana extra",
    ])
      expect((await arnOf(arn)).userArn).toBeNull();
  });

  it.each(["InvalidClientTokenId", "SignatureDoesNotMatch"])(
    "says AWS refused the key (%s)",
    async (code) => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(xml(403, errorXml(code))),
      );
      expect(await identify()).toEqual({ status: "refused", code });
    },
  );

  it.each([
    "Signature expired: 20261222T092628Z is now earlier than 20261222T093128Z (20261222T094628Z - 15 min.)",
    "Signature not yet current: 20261222T100628Z is still later than 20261222T100128Z (20261222T094628Z + 15 min.)",
  ])(
    "does not blame the secret for a clock that is off (%s)",
    async (message) => {
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockResolvedValue(
            xml(403, errorXml("SignatureDoesNotMatch", message)),
          ),
      );
      expect(await identify()).toEqual({ status: "unknown" });
    },
  );

  it("says nothing about the key when AWS cannot be asked, is down, or throttles", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    expect(await identify()).toEqual({ status: "unknown" });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(xml(503, "")));
    expect(await identify()).toEqual({ status: "unknown" });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(xml(400, errorXml("Throttling"))),
    );
    expect(await identify()).toEqual({ status: "unknown" });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(xml(200, "<html>")));
    expect(await identify()).toEqual({ status: "unknown" });
  });
});
