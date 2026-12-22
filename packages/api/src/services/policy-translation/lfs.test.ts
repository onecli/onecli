import { describe, expect, it } from "vitest";
import { classifyLfsBatchBody, isLfsBatchPath } from "./lfs";

// The TS twin of `policy-engine/src/lfs.rs`'s tests: the same cases, so the
// two ports cannot drift.

describe("classifyLfsBatchBody", () => {
  it("reads a download only when the body provably asks for one", () => {
    expect(
      classifyLfsBatchBody(
        '{"operation":"download","objects":[{"oid":"a","size":1}]}',
      ),
    ).toBe("download");
    expect(classifyLfsBatchBody('{ "operation" : "download" }')).toBe(
      "download",
    );
  });

  it("reads everything else as an upload", () => {
    for (const body of [
      undefined,
      null,
      "",
      "not json",
      "[]",
      '"download"',
      '{"operation":"upload"}',
      '{"operation":"DOWNLOAD"}',
      '{"operation":["download"]}',
      '{"objects":[]}',
      '{"operation":"download","operation":"upload"}',
      '{"operation":"upload","operation":"download"}',
      '{"operatio\\u006e":"download"}',
      '{"operation":"download","x\\"y":1}',
      '{"operation":"download"',
    ]) {
      expect(classifyLfsBatchBody(body), String(body)).toBe("upload");
    }
  });

  it("is not fooled by a nested operation key", () => {
    expect(
      classifyLfsBatchBody(
        '{"ref":{"operation":"download"},"operation":"upload"}',
      ),
    ).toBe("upload");
    expect(
      classifyLfsBatchBody(
        '{"ref":{"operation":"upload"},"operation":"download"}',
      ),
    ).toBe("download");
  });
});

describe("isLfsBatchPath", () => {
  it("is the batch endpoint under any repository path, query or not", () => {
    expect(isLfsBatchPath("/acme/web.git/info/lfs/objects/batch")).toBe(true);
    expect(isLfsBatchPath("/g/sub/web/info/lfs/objects/batch?x=1")).toBe(true);
    expect(isLfsBatchPath("/acme/web.git/info/lfs/locks")).toBe(false);
    expect(isLfsBatchPath("/acme/web.git/git-upload-pack")).toBe(false);
    // A repository path may hold `/info/lfs/` itself: the batch is still
    // one, so its body is still read.
    expect(isLfsBatchPath("/info/lfs/info/lfs/objects/batch")).toBe(true);
    expect(
      isLfsBatchPath("/acme/web.git/info/lfs/x/info/lfs/objects/batch"),
    ).toBe(true);
  });
});
