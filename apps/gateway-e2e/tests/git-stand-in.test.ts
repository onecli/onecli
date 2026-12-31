import { expect, test } from "vitest";

import { hasGit, startGitHubStandIn } from "../src/git.js";
import { throughProxy } from "../src/proxy.js";

/**
 * The GitHub stand-in when git answers without reading the request's body
 * (no gateway, no database).
 *
 * git refuses a path it does not serve and exits at once. The body here is
 * far larger than a pipe holds, so writing it always meets a closed pipe.
 * Left unhandled, that error fails the whole run, whichever scene is on.
 */
test.skipIf(!hasGit)(
  "git's answer arrives when git exits before it reads the body",
  async () => {
    const token = "gho_standInAccount";
    const up = await startGitHubStandIn({ first: token, second: "gho_other" });
    try {
      const res = await throughProxy(up.url, {
        method: "POST",
        url: "http://github.com/acme/web.git/not-a-git-service",
        headers: {
          authorization: `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
        },
        body: "x".repeat(4_000_000),
      });
      expect(res.status).toBe(404);
      expect(up.take().map((r) => r.auth)).toEqual(["first"]);
    } finally {
      await up.close();
    }
  },
);
