import { afterEach, describe, expect, it, vi } from "vitest";
import { allowedAwsServices } from "./aws-access";

// AWS's documented example key, in parts, so the file holds no key-shaped
// literal.
const KEY_ID = "AKIAIOSFODNN7EXAMPLE";
const SECRET = ["wJalrXUtnFEMI", "K7MDENG", "bPxRfiCYEXAMPLEKEY"].join("/");
const USER_ARN = "arn:aws:iam::123456789012:user/dana";
const JOB_ID = "examplef-1305-c245-eba4-71fe298bcda7";

const startedXml = (jobId = JOB_ID) =>
  `<GenerateServiceLastAccessedDetailsResponse xmlns="https://iam.amazonaws.com/doc/2010-05-08/"><GenerateServiceLastAccessedDetailsResult><JobId>${jobId}</JobId></GenerateServiceLastAccessedDetailsResult></GenerateServiceLastAccessedDetailsResponse>`;
const pageXml = (
  status: string,
  namespaces: string[] = [],
  next?: { truncated: boolean; marker?: string },
) =>
  `<GetServiceLastAccessedDetailsResponse xmlns="https://iam.amazonaws.com/doc/2010-05-08/"><GetServiceLastAccessedDetailsResult><JobStatus>${status}</JobStatus>${
    status === "COMPLETED"
      ? `<IsTruncated>${next?.truncated ?? false}</IsTruncated>${
          next?.marker === undefined ? "" : `<Marker>${next.marker}</Marker>`
        }<ServicesLastAccessed>${namespaces
          .map(
            (namespace) =>
              `<member><ServiceName>Example</ServiceName><ServiceNamespace>${namespace}</ServiceNamespace><TotalAuthenticatedEntities>0</TotalAuthenticatedEntities></member>`,
          )
          .join("")}</ServicesLastAccessed>`
      : ""
  }</GetServiceLastAccessedDetailsResult></GetServiceLastAccessedDetailsResponse>`;
const errorXml = (code: string) =>
  `<ErrorResponse xmlns="https://iam.amazonaws.com/doc/2010-05-08/"><Error><Type>Sender</Type><Code>${code}</Code><Message>No.</Message></Error></ErrorResponse>`;
const xml = (status: number, body: string) => new Response(body, { status });

const GENERATE =
  "Action=GenerateServiceLastAccessedDetails&Version=2010-05-08&Arn=arn%3Aaws%3Aiam%3A%3A123456789012%3Auser%2Fdana";
const GET = `Action=GetServiceLastAccessedDetails&Version=2010-05-08&JobId=${JOB_ID}&MaxItems=1000`;

/** A clock that only the injected wait moves: no test sleeps. */
const timing = () => {
  let at = 0;
  const wait = vi.fn(async (ms: number) => {
    at += ms;
  });
  return {
    wait,
    now: () => at,
    advance: (ms: number) => {
      at += ms;
    },
  };
};

/** `fetch`, answering each call in turn. */
const answers = (...responses: Response[]) => {
  const fetchMock = vi.fn();
  for (const response of responses) fetchMock.mockResolvedValueOnce(response);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
};

const ask = (clock = timing(), region = "us-east-1") =>
  allowedAwsServices(
    { accessKeyId: KEY_ID, secretAccessKey: SECRET },
    region,
    USER_ARN,
    clock,
  );

const bodies = (fetchMock: ReturnType<typeof vi.fn>): unknown[] =>
  fetchMock.mock.calls.map((call) => (call as [string, RequestInit])[1].body);

describe("allowedAwsServices", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("starts the user's report, reads it, and answers its services once each, sorted", async () => {
    const fetchMock = answers(
      xml(200, startedXml()),
      xml(200, pageXml("COMPLETED", ["s3", "ec2", "execute-api", "s3"])),
    );
    const clock = timing();
    expect(await ask(clock, "eu-west-2")).toEqual(["ec2", "execute-api", "s3"]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(clock.wait).not.toHaveBeenCalled();
    const [url, generate] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://iam.amazonaws.com/");
    expect(generate.method).toBe("POST");
    expect(generate.body).toBe(GENERATE);
    expect(generate.redirect).toBe("error");
    expect(generate.signal).toBeInstanceOf(AbortSignal);
    expect((generate.headers as Record<string, string>).authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/\d{8}\/us-east-1\/iam\/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=[0-9a-f]{64}$/,
    );
    const [getUrl, get] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(getUrl).toBe("https://iam.amazonaws.com/");
    expect(get.body).toBe(GET);
  });

  it("asks the partition of the key's region", async () => {
    const fetchMock = answers(
      xml(200, startedXml()),
      xml(200, pageXml("COMPLETED", ["s3"])),
    );
    expect(await ask(timing(), "cn-northwest-1")).toEqual(["s3"]);
    const [url, generate] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://iam.cn-north-1.amazonaws.com.cn/");
    expect(
      (generate.headers as Record<string, string>).authorization,
    ).toContain("/cn-north-1/iam/aws4_request");
  });

  it("answers an empty list, not null, when the user's policies allow no service", async () => {
    answers(xml(200, startedXml()), xml(200, pageXml("COMPLETED", [])));
    expect(await ask()).toEqual([]);
  });

  it("waits and asks again while the report is in progress", async () => {
    const fetchMock = answers(
      xml(200, startedXml()),
      xml(200, pageXml("IN_PROGRESS")),
      xml(200, pageXml("IN_PROGRESS")),
      xml(200, pageXml("COMPLETED", ["sqs"])),
    );
    const clock = timing();
    expect(await ask(clock)).toEqual(["sqs"]);
    expect(clock.wait.mock.calls).toEqual([[250], [250]]);
    expect(bodies(fetchMock)).toEqual([GENERATE, GET, GET, GET]);
  });

  it("follows the marker through a long report's pages", async () => {
    const fetchMock = answers(
      xml(200, startedXml()),
      xml(
        200,
        pageXml("COMPLETED", ["s3", "ec2"], {
          truncated: true,
          marker: "page/2+a=",
        }),
      ),
      xml(
        200,
        pageXml("COMPLETED", ["iam", "s3"], {
          truncated: true,
          marker: "page3",
        }),
      ),
      xml(200, pageXml("COMPLETED", ["athena"])),
    );
    expect(await ask()).toEqual(["athena", "ec2", "iam", "s3"]);
    expect(bodies(fetchMock)).toEqual([
      GENERATE,
      GET,
      `${GET}&Marker=page%2F2%2Ba%3D`,
      `${GET}&Marker=page3`,
    ]);
  });

  it("is null for a page cut short with no marker to follow", async () => {
    answers(
      xml(200, startedXml()),
      xml(200, pageXml("COMPLETED", ["s3"], { truncated: true })),
    );
    expect(await ask()).toBeNull();
  });

  it("is null when the report failed", async () => {
    const fetchMock = answers(
      xml(200, startedXml()),
      xml(200, pageXml("FAILED")),
    );
    expect(await ask()).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("is null, and asks no more, when the key may not start the report", async () => {
    const fetchMock = answers(xml(403, errorXml("AccessDenied")));
    expect(await ask()).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("is null when the key may not read the report", async () => {
    const fetchMock = answers(
      xml(200, startedXml()),
      xml(403, errorXml("AccessDenied")),
    );
    expect(await ask()).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("is null when AWS cannot be asked, at either step, and never throws", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    expect(await ask()).toBeNull();
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(xml(200, startedXml()))
        .mockRejectedValueOnce(new Error("offline")),
    );
    expect(await ask()).toBeNull();
    // Thrown, not rejected, and with the secret in its message.
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        throw new Error(SECRET);
      }),
    );
    expect(await ask()).toBeNull();
  });

  it("is null when an answer's body cannot be read", async () => {
    const broken = xml(200, "");
    vi.spyOn(broken, "text").mockRejectedValue(new Error("cut"));
    answers(broken);
    expect(await ask()).toBeNull();
  });

  it("stops at its time budget, counted over the whole question", async () => {
    const clock = timing();
    // Each answer takes a second: six seconds are gone before 20 polls.
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      clock.advance(1000);
      return xml(
        200,
        init.body === GENERATE ? startedXml() : pageXml("IN_PROGRESS"),
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    expect(await ask(clock)).toBeNull();
    expect(clock.now()).toBeLessThanOrEqual(6000);
    expect(fetchMock.mock.calls.length).toBeLessThan(8);
  });

  it("asks nothing once the budget is spent", async () => {
    const clock = timing();
    const fetchMock = vi.fn(async () => {
      clock.advance(6000);
      return xml(200, startedXml());
    });
    vi.stubGlobal("fetch", fetchMock);
    expect(await ask(clock)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reads the job at most 20 times", async () => {
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) =>
      xml(200, init.body === GENERATE ? startedXml() : pageXml("IN_PROGRESS")),
    );
    vi.stubGlobal("fetch", fetchMock);
    // A wait that takes no time: only the count can stop it.
    const wait = vi.fn(async () => {});
    expect(
      await allowedAwsServices(
        { accessKeyId: KEY_ID, secretAccessKey: SECRET },
        "us-east-1",
        USER_ARN,
        { wait, now: () => 0 },
      ),
    ).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(21);
  });

  it.each([
    ["no job id", [xml(200, "<html>")]],
    ["an empty job id", [xml(200, startedXml(""))]],
    ["no job status", [xml(200, startedXml()), xml(200, "<html>")]],
    [
      "a status it does not know",
      [xml(200, startedXml()), xml(200, pageXml("PAUSED"))],
    ],
    [
      "a completed page that does not say whether it is the last",
      [
        xml(200, startedXml()),
        xml(
          200,
          "<JobStatus>COMPLETED</JobStatus><ServiceNamespace>s3</ServiceNamespace>",
        ),
      ],
    ],
  ])("is null for an answer it cannot read: %s", async (_name, responses) => {
    answers(...responses);
    expect(await ask()).toBeNull();
  });

  it("drops what is not a service's namespace", async () => {
    answers(
      xml(200, startedXml()),
      xml(
        200,
        pageXml("COMPLETED", [
          "s3",
          "S3",
          "",
          "ec2 ",
          "a_b",
          "../etc",
          "&lt;script&gt;",
          "x".repeat(65),
          "x".repeat(64),
          "execute-api",
        ]),
      ),
    );
    expect(await ask()).toEqual(["execute-api", "s3", "x".repeat(64)]);
  });

  it("signs with the secret and never sends it", async () => {
    const fetchMock = answers(
      xml(200, startedXml()),
      xml(200, pageXml("IN_PROGRESS")),
      xml(
        200,
        pageXml("COMPLETED", ["s3"], { truncated: true, marker: "next" }),
      ),
      xml(200, pageXml("COMPLETED", ["ec2"])),
    );
    expect(await ask()).toEqual(["ec2", "s3"]);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    for (const call of fetchMock.mock.calls) {
      const [url, init] = call as [string, RequestInit];
      const headers = init.headers as Record<string, string>;
      const sent = [url, String(init.body), ...Object.entries(headers).flat()];
      for (const value of sent) {
        expect(value).not.toContain(SECRET);
        expect(value).not.toContain(encodeURIComponent(SECRET));
      }
      expect(headers.authorization).toMatch(/Signature=[0-9a-f]{64}$/);
    }
  });
});
