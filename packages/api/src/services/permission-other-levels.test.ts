import { describe, expect, it } from "vitest";
import {
  getAppPermissionDefinitions,
  registerAppPermission,
} from "../apps/app-permissions";
import { stricterLevel } from "../lib/permission-levels";
import { permissionStack } from "../testing/permission-stack";
import { ServiceError } from "./errors";
import { evaluateNew } from "./policy-translation/evaluator";
import {
  assertPermissionWrite,
  otherSplitOf,
  permissionRowsOf,
  servicePermissionsFrom,
  toolClassesOf,
  writeAsks,
} from "./permission-service";
import { writeOf } from "./vault-tool-allow";
import type {
  PermissionLevel,
  PermissionRow,
  PermissionRuleRow,
  PermissionService,
  PermissionWrite,
} from "./permission-service";

/**
 * Other reads and other writes: the two levels of a request that is none of
 * an app's tools. What the reader says of stored rows, the rows a write
 * stores, and what a write is refused for.
 */

const tool = (id: string, methods: string[]) => ({
  id,
  name: id,
  description: id,
  hostPattern: "api.split-probe.test",
  pathPattern: `/${id}`,
  ...(methods.length === 1 ? { method: methods[0] } : { methods }),
});

registerAppPermission({
  provider: "split-probe",
  groups: [
    { category: "read", tools: [tool("look", ["GET"]), tool("peek", [])] },
    {
      category: "write",
      tools: [tool("change", ["POST", "PATCH"]), tool("sync", ["GET", "PUT"])],
    },
  ],
});

const APP: PermissionService = {
  table: "connection",
  id: "c1",
  provider: "split-probe",
};
const KEY: PermissionService = { table: "secret", id: "s1" };
const AWS: PermissionService = {
  table: "connection",
  id: "c1",
  provider: "aws",
};
const POSTGRES: PermissionService = {
  table: "connection",
  id: "c1",
  provider: "postgres",
};
const NO_CATALOG: PermissionService = {
  table: "connection",
  id: "c1",
  provider: "no-such-app",
};

const stored = (
  service: PermissionService,
  rows: PermissionRow[],
): PermissionRuleRow[] =>
  rows.map((row) => ({
    action: row.level === "never" ? "block" : "allow",
    requireApproval: row.level === "ask",
    targets: [
      service.table === "secret"
        ? {
            kind: "secret",
            secretId: service.id,
            appConnectionId: null,
            appTools: [],
            method: row.method,
          }
        : {
            kind: "connection",
            secretId: null,
            appConnectionId: service.id,
            appTools: row.tools,
            method: row.method,
          },
    ],
  }));

/** What a write reads back as. */
const roundTrip = (service: PermissionService, write: PermissionWrite) =>
  servicePermissionsFrom(
    service,
    stored(service, permissionRowsOf(service, write)),
  );

const levelsOf = (p: ReturnType<typeof roundTrip>) =>
  Object.fromEntries(p.tools.map((t) => [t.tool, t.level]));

const row = (
  name: string,
  level: PermissionLevel,
  tools: string[],
  method: string | null = null,
): PermissionRow => ({ name, level, tools, method });

const refusal = (service: PermissionService, write: PermissionWrite) => {
  try {
    assertPermissionWrite(service, write);
  } catch (error) {
    if (error instanceof ServiceError) return error.code;
    throw error;
  }
  return null;
};

describe("stricterLevel", () => {
  it("orders never over ask over allow, and unset wins", () => {
    expect(stricterLevel("allow", "ask")).toBe("ask");
    expect(stricterLevel("never", "ask")).toBe("never");
    expect(stricterLevel("allow", "allow")).toBe("allow");
    expect(stricterLevel(null, "allow")).toBeNull();
    expect(stricterLevel("never", null)).toBeNull();
  });
});

describe("otherSplitOf", () => {
  it("is false for a key and for an app with no catalog", () => {
    expect(otherSplitOf(APP)).toBe(true);
    expect(otherSplitOf(KEY)).toBe(false);
    expect(otherSplitOf(NO_CATALOG)).toBe(false);
  });

  it("is false for exactly the apps where the method does not tell a read from a write", () => {
    const oneLevel = getAppPermissionDefinitions()
      .map((definition) => definition.provider)
      .filter((provider) => !otherSplitOf({ ...APP, provider }));
    expect(oneLevel.sort()).toEqual([
      // A GET runs any Action.
      "aws",
      "aws-role",
      // Every statement is a tool.
      "postgres",
      // GET /tooling/executeAnonymous runs Apex.
      "salesforce",
      // GET …/datasetVersions/{id}:restore overwrites the dataset.
      "vertex-ai",
    ]);
  });
});

describe("permissionRowsOf", () => {
  it("writes today's rows, unchanged, when the two levels are left out", () => {
    expect(
      permissionRowsOf(APP, {
        service: "ask",
        tools: [{ tool: "look", level: "allow" }],
      }),
    ).toEqual([
      row("Permission look", "allow", ["look"]),
      row("Permission", "ask", []),
    ]);
  });

  it("writes the same rows when both levels equal the service's", () => {
    const plain = { service: "ask", tools: [] } satisfies PermissionWrite;
    expect(
      permissionRowsOf(APP, {
        ...plain,
        otherReads: "ask",
        otherWrites: "ask",
      }),
    ).toEqual(permissionRowsOf(APP, plain));
  });

  it("reads stricter: the reads row first, narrowed to GET and HEAD", () => {
    const rows = permissionRowsOf(APP, {
      service: "allow",
      otherReads: "ask",
      tools: [{ tool: "look", level: "ask" }],
    });
    expect(rows).toEqual([
      row("Permission look", "ask", ["look"]),
      // Every other tool of the catalog, by name, at the service's level.
      row("Permission peek", "allow", ["peek"]),
      row("Permission change", "allow", ["change"]),
      row("Permission sync", "allow", ["sync"]),
      row("Permission other reads", "ask", [], "GET,HEAD"),
      row("Permission other writes", "allow", []),
    ]);
  });

  it("writes stricter: the writes row first, narrowed to every other method", () => {
    const rows = permissionRowsOf(APP, {
      service: "allow",
      otherWrites: "never",
      tools: [],
    });
    expect(rows.slice(-2)).toEqual([
      row("Permission other writes", "never", [], "!GET,HEAD"),
      row("Permission other reads", "allow", []),
    ]);
  });

  it("puts the stricter row first and narrows it by method", () => {
    const levels: PermissionLevel[] = ["allow", "ask", "never"];
    const rank = { allow: 0, ask: 1, never: 2 };
    for (const otherReads of levels) {
      for (const otherWrites of levels) {
        const rows = permissionRowsOf(APP, {
          service: "allow",
          otherReads,
          otherWrites,
          tools: [],
        }).filter((r) => r.tools.length === 0);
        const narrowed = rows.filter((r) => r.method !== null);
        const open = rows.filter((r) => r.method === null);
        expect(open).toHaveLength(1);
        expect(narrowed.length).toBe(otherReads === otherWrites ? 0 : 1);
        // An engine that ignored the method would stop at the first row:
        // the stricter one.
        for (const n of narrowed) {
          expect(rows[0]).toBe(n);
          expect(rank[n.level]).toBeGreaterThan(rank[open[0]!.level]);
        }
      }
    }
  });

  it("names every tool when both levels differ from the service's alike", () => {
    const rows = permissionRowsOf(APP, {
      service: "allow",
      otherReads: "never",
      otherWrites: "never",
      tools: [],
    });
    expect(rows.map((r) => [r.tools, r.level, r.method])).toEqual([
      [["look"], "allow", null],
      [["peek"], "allow", null],
      [["change"], "allow", null],
      [["sync"], "allow", null],
      [[], "never", null],
    ]);
  });

  it("writes tool rows alone for a service with no level", () => {
    expect(
      permissionRowsOf(APP, {
        service: null,
        tools: [{ tool: "look", level: "ask" }],
      }),
    ).toEqual([row("Permission look", "ask", ["look"])]);
  });
});

describe("the reader, on two levels", () => {
  it("reads one row with no method as both levels", () => {
    const perms = roundTrip(APP, { service: "ask", tools: [] });
    expect([perms.service, perms.otherReads, perms.otherWrites]).toEqual([
      "ask",
      "ask",
      "ask",
    ]);
    expect(perms.otherSplit).toBe(true);
  });

  it("reads back what was written, and the service as the stricter", () => {
    const reads = roundTrip(APP, {
      service: "allow",
      otherReads: "ask",
      tools: [{ tool: "change", level: "never" }],
    });
    expect([reads.service, reads.otherReads, reads.otherWrites]).toEqual([
      "ask",
      "ask",
      "allow",
    ]);
    // No tool moved with the two levels.
    expect(levelsOf(reads)).toEqual({
      look: "allow",
      peek: "allow",
      change: "never",
      sync: "allow",
    });

    const writes = roundTrip(APP, {
      service: "allow",
      otherWrites: "never",
      tools: [],
    });
    expect([writes.service, writes.otherReads, writes.otherWrites]).toEqual([
      "never",
      "allow",
      "never",
    ]);
    expect(new Set(Object.values(levelsOf(writes)))).toEqual(
      new Set(["allow"]),
    );
  });

  it("reads rows shaped as the move to vaults left them", () => {
    // Two whole-app rows and no row for most tools.
    const rules = stored(APP, [
      row("look", "never", ["look"]),
      row("reads", "allow", [], "GET,HEAD"),
      row("writes", "ask", []),
    ]);
    const perms = servicePermissionsFrom(APP, rules);
    expect([perms.service, perms.otherReads, perms.otherWrites]).toEqual([
      "ask",
      "allow",
      "ask",
    ]);
    // A tool with no row gets what the gateway gives it: `peek` answers on
    // any method and `sync` on GET and PUT, so the stricter. `change` never
    // reads.
    expect(levelsOf(perms)).toEqual({
      look: "never",
      peek: "ask",
      change: "ask",
      sync: "ask",
    });
  });

  it("gives a tool that only reads the level of other reads", () => {
    const rules = stored(APP, [
      row("reads", "ask", [], "GET,HEAD"),
      row("writes", "allow", []),
    ]);
    expect(levelsOf(servicePermissionsFrom(APP, rules))).toEqual({
      look: "ask",
      peek: "ask",
      change: "allow",
      sync: "ask",
    });
  });

  it("reads a lone narrowed row as one level set and the other not", () => {
    const rules = stored(APP, [row("reads", "allow", [], "GET,HEAD")]);
    const perms = servicePermissionsFrom(APP, rules);
    expect([perms.service, perms.otherReads, perms.otherWrites]).toEqual([
      null,
      "allow",
      null,
    ]);
    expect(levelsOf(perms)).toEqual({
      look: "allow",
      peek: null,
      change: null,
      sync: null,
    });
  });

  it("a key has one level, whatever a row's method says", () => {
    const perms = servicePermissionsFrom(
      KEY,
      stored(KEY, [row("k", "ask", [], "GET,HEAD")]),
    );
    expect(perms).toEqual({
      service: "ask",
      otherReads: "ask",
      otherWrites: "ask",
      otherSplit: false,
      tools: [],
    });
  });
});

describe("assertPermissionWrite, on two levels", () => {
  it("takes two different levels on an app that lists tools", () => {
    expect(
      refusal(APP, { service: "allow", otherReads: "ask", tools: [] }),
    ).toBeNull();
    expect(
      refusal(APP, {
        service: "ask",
        otherReads: "never",
        otherWrites: "allow",
        tools: [],
      }),
    ).toBeNull();
  });

  it("refuses either level on a key", () => {
    expect(
      refusal(KEY, { service: "allow", otherReads: "allow", tools: [] }),
    ).toBe("UNPROCESSABLE");
    expect(
      refusal(KEY, { service: "allow", otherWrites: "ask", tools: [] }),
    ).toBe("UNPROCESSABLE");
  });

  it("refuses either level with no service level", () => {
    expect(refusal(APP, { service: null, otherReads: "ask", tools: [] })).toBe(
      "UNPROCESSABLE",
    );
    expect(refusal(APP, { service: null, otherWrites: "ask", tools: [] })).toBe(
      "UNPROCESSABLE",
    );
  });

  it("refuses two different levels where the service takes one", () => {
    for (const service of [AWS, POSTGRES, NO_CATALOG]) {
      expect(
        refusal(service, { service: "allow", otherReads: "ask", tools: [] }),
        service.table === "connection" ? service.provider : "",
      ).toBe("UNPROCESSABLE");
      // The same level twice is one level.
      expect(
        refusal(service, {
          service: "ask",
          otherReads: "ask",
          otherWrites: "ask",
          tools: [],
        }),
      ).toBeNull();
    }
  });
});

describe("what Always allow writes back", () => {
  it("keeps the two levels of an app that takes two", () => {
    const perms = roundTrip(APP, {
      service: "allow",
      otherReads: "ask",
      tools: [{ tool: "change", level: "never" }],
    });
    const write = writeOf(perms);
    expect(write).toEqual({
      service: "ask",
      otherWrites: "allow",
      tools: [
        { tool: "look", level: "allow" },
        { tool: "peek", level: "allow" },
        { tool: "change", level: "never" },
        { tool: "sync", level: "allow" },
      ],
    });
    expect(refusal(APP, write)).toBeNull();
    // It reads back as it was.
    const back = roundTrip(APP, write);
    expect([back.otherReads, back.otherWrites]).toEqual(["ask", "allow"]);
    expect(levelsOf(back)).toEqual(levelsOf(perms));
  });

  it("writes one level, the stricter, for a service that takes one", () => {
    // Two rows from before vaults, on a service where a GET can delete.
    const perms = servicePermissionsFrom(
      AWS,
      stored(AWS, [
        row("reads", "allow", [], "GET,HEAD"),
        row("writes", "ask", []),
      ]),
    );
    expect([perms.otherReads, perms.otherWrites, perms.otherSplit]).toEqual([
      "allow",
      "ask",
      false,
    ]);
    const write = writeOf(perms);
    expect(write.service).toBe("ask");
    expect(write.otherReads).toBeUndefined();
    expect(write.otherWrites).toBeUndefined();
    // Not refused for holding two levels, and no request is looser after.
    expect(refusal(AWS, write)).toBeNull();
    const back = roundTrip(AWS, write);
    expect([back.otherReads, back.otherWrites]).toEqual(["ask", "ask"]);
  });
});

describe("writeAsks", () => {
  it("finds an ask in either new level", () => {
    expect(writeAsks({ service: "allow", tools: [] })).toBe(false);
    expect(writeAsks({ service: "allow", otherReads: "ask", tools: [] })).toBe(
      true,
    );
    expect(writeAsks({ service: "never", otherWrites: "ask", tools: [] })).toBe(
      true,
    );
  });
});

describe("the rows a write stores, on the evaluator the gateway mirrors", () => {
  // A real catalog: `GET /api/projects/` is none of PostHog's tools.
  const LISTED_APP = {
    profileId: "prof",
    connectionId: "conn",
    provider: "posthog",
  };
  const readTools = [...toolClassesOf("posthog")]
    .filter(([, cls]) => cls === "read")
    .map(([tool]) => tool);
  const decide = (write: PermissionWrite, method: string, path: string) => {
    const decision = evaluateNew(permissionStack(write, LISTED_APP), {
      host: "us.posthog.com",
      path,
      method,
      hasInjections: true,
      isLlmHost: false,
      winningConnectionId: LISTED_APP.connectionId,
      profileId: LISTED_APP.profileId,
    });
    return decision.action === "block"
      ? "never"
      : decision.requireApproval
        ? "ask"
        : "allow";
  };
  const readsAsk = readTools.map((tool) => ({ tool, level: "ask" as const }));

  it("one level at allow lets an unlisted GET through, read tools asking or not", () => {
    expect(readTools.length).toBeGreaterThan(0);
    const write = { service: "allow" as const, tools: readsAsk };
    expect(decide(write, "GET", "/api/projects/")).toBe("allow");
  });

  it("other reads at ask holds it, and an unlisted write still passes", () => {
    const write: PermissionWrite = {
      service: "allow",
      otherReads: "ask",
      tools: readsAsk,
    };
    expect(decide(write, "GET", "/api/projects/")).toBe("ask");
    expect(decide(write, "HEAD", "/api/projects/")).toBe("ask");
    expect(decide(write, "POST", "/api/none-of-the-tools/")).toBe("allow");
    expect(decide(write, "DELETE", "/api/none-of-the-tools/")).toBe("allow");
  });

  it("other writes at never refuses an unlisted write, and reads still pass", () => {
    const write: PermissionWrite = {
      service: "allow",
      otherWrites: "never",
      tools: [],
    };
    expect(decide(write, "GET", "/api/projects/")).toBe("allow");
    expect(decide(write, "POST", "/api/none-of-the-tools/")).toBe("never");
  });
});
