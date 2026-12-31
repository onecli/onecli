import { describe, expect, it } from "vitest";
import {
  getAppPermissionDefinition,
  getAppPermissionDefinitions,
} from "../apps/app-permissions";
import { PERMISSION_LEVELS, STRICTNESS } from "../lib/permission-levels";
import { permissionStack } from "../testing/permission-stack";
import { evaluateNew } from "./policy-translation/evaluator";
import { appTargetMatches } from "./policy-translation/translate/app-catalog";
import type { PolicyRequest } from "./policy-translation/types";
import {
  otherSplitOf,
  permissionRowsOf,
  servicePermissionsFrom,
  toolClassesOf,
} from "./permission-service";
import type { PermissionLevel, PermissionWrite } from "./permission-service";
import { samplesOf, toolOverlapOf } from "./permission-tool-order";

/**
 * Two tools of an app can describe one request, and the gateway stops at the
 * first row that matches. These tests send such requests through the
 * evaluator the gateway mirrors, on the rows a save stores.
 */

const TARGET = { profileId: "prof", connectionId: "conn" };

/** What the rows of a save decide for a request. */
const decider = (provider: string, write: PermissionWrite) => {
  const rules = permissionStack(write, { ...TARGET, provider });
  return (request: PolicyRequest): PermissionLevel => {
    const decision = evaluateNew(rules, {
      ...request,
      profileId: TARGET.profileId,
      winningConnectionId: TARGET.connectionId,
    });
    if (decision.action === "block") return "never";
    return decision.requireApproval ? "ask" : "allow";
  };
};

const get = (host: string, path: string): PolicyRequest => ({
  host,
  path,
  method: "GET",
  hasInjections: true,
  isLlmHost: false,
});

/** Every tool of the app at `rest`, but the ones given. */
const levels = (
  provider: string,
  rest: PermissionLevel,
  given: Record<string, PermissionLevel>,
): PermissionWrite["tools"] =>
  [...toolClassesOf(provider).keys()].map((tool) => ({
    tool,
    level: given[tool] ?? rest,
  }));

/** What a save sends: only the tools that differ from the service's level. */
const short = (write: PermissionWrite): PermissionWrite => ({
  ...write,
  tools: write.tools.filter((t) => t.level !== write.service),
});

describe("GitHub: 'Read repository' covers the pull requests too", () => {
  const pulls = get("api.github.com", "/repos/acme/web/pulls");
  const pullsLevel = (write: PermissionWrite) =>
    decider("github", write)(pulls);

  it.each<[string, Partial<PermissionWrite>]>([
    ["one level", { service: "ask" }],
    ["other writes at Never", { service: "never", otherReads: "ask" }],
    ["other reads at Never", { service: "never", otherWrites: "ask" }],
    ["other reads allowed", { service: "ask", otherReads: "allow" }],
  ])(
    "most tools asking and 'Read repository' allowed, %s: 'List pull requests' still asks",
    (_name, base) => {
      const write: PermissionWrite = {
        service: "ask",
        ...base,
        tools: levels("github", "ask", { get_repo: "allow" }),
      };
      expect(pullsLevel(write)).toBe("ask");
      expect(pullsLevel(short(write))).toBe("ask");
    },
  );

  it.each<[string, Partial<PermissionWrite>]>([
    ["one level", { service: "allow" }],
    ["other writes at Never", { service: "never", otherReads: "allow" }],
  ])(
    "only 'List pull requests' asking, %s: it still asks, in whatever order the tools are named",
    (_name, base) => {
      const tools = levels("github", "allow", { list_pulls: "ask" });
      for (const order of [tools, [...tools].reverse()]) {
        const write: PermissionWrite = {
          service: "allow",
          ...base,
          tools: order,
        };
        expect(pullsLevel(write)).toBe("ask");
        expect(pullsLevel(short(write))).toBe("ask");
      }
    },
  );

  it("a narrow tool allowed under a broad one at Never still works", () => {
    const tools = [{ tool: "list_pulls", level: "allow" as const }];
    expect(pullsLevel({ service: "never", tools })).toBe("allow");
    expect(pullsLevel({ service: "never", otherReads: "allow", tools })).toBe(
      "allow",
    );
  });

  it("a narrow tool asking holds other spellings of its path too, under a broad one allowed", () => {
    const decide = decider("github", {
      service: "never",
      tools: [
        { tool: "get_repo", level: "allow" },
        { tool: "list_pulls", level: "ask" },
      ],
    });
    for (const path of [
      "/repos/acme/web/Pulls",
      "/repos/acme/web/pulls/",
      "/repos/acme/web//pulls",
    ]) {
      expect(decide(get("api.github.com", path)), path).toBe("ask");
    }
  });

  it("names a tool the save left out only where another would decide it", () => {
    const named = (tools: PermissionWrite["tools"]) =>
      permissionRowsOf(
        { table: "connection", id: "c", provider: "github" },
        { service: "ask", tools },
      ).flatMap((row) => row.tools);
    // `get_repo` covers what these two are named for.
    expect(named([{ tool: "get_repo", level: "allow" }]).sort()).toEqual([
      "get_repo",
      "list_issues",
      "list_pulls",
    ]);
    expect(named([{ tool: "list_pulls", level: "allow" }])).toEqual([
      "list_pulls",
    ]);
  });
});

describe("Linear: every query is one POST /graphql", () => {
  const query: PolicyRequest = {
    ...get("api.linear.app", "/graphql"),
    method: "POST",
    body: '{"query":"query { issues { nodes { id } } }"}',
  };

  it("two tools that cannot be told apart take the stricter level", () => {
    const { overlaps, narrower } = toolOverlapOf("linear");
    const [first, second] = [...toolClassesOf("linear")]
      .filter(([, cls]) => cls === "read")
      .map(([tool]) => tool);
    if (!first || !second) throw new Error("linear lists two read tools");
    expect(overlaps(first, second)).toBe(true);
    expect(narrower(first, second)).toBe(false);
    for (const service of PERMISSION_LEVELS) {
      const tools = levels("linear", "allow", { [second]: "never" });
      expect(decider("linear", short({ service, tools }))(query)).toBe("never");
    }
  });
});

describe("Linear: files have a host of their own", () => {
  const file = get("uploads.linear.app", "/org/file/id");

  it("no other tool describes a file, so the row order cannot change its level", () => {
    const { overlaps } = toolOverlapOf("linear");
    for (const tool of toolClassesOf("linear").keys()) {
      if (tool === "download_file") continue;
      expect(overlaps("download_file", tool)).toBe(false);
    }
    for (const level of PERMISSION_LEVELS) {
      for (const rest of PERMISSION_LEVELS) {
        const tools = levels("linear", rest, { download_file: level });
        expect(decider("linear", { service: rest, tools })(file)).toBe(level);
      }
    }
  });

  // Permissions saved before the catalog had the tool hold no row for it.
  it.each(PERMISSION_LEVELS)(
    "rows with none for the file tool give it the level of other reads: %s",
    (otherReads) => {
      for (const others of PERMISSION_LEVELS) {
        const write: PermissionWrite = {
          service: otherReads,
          otherReads,
          otherWrites: others,
          tools: levels("linear", others, {}),
        };
        const stored = permissionStack(write, {
          ...TARGET,
          provider: "linear",
        }).filter((row) => row.name !== "Permission download_file");
        const decision = evaluateNew(stored, {
          ...file,
          profileId: TARGET.profileId,
          winningConnectionId: TARGET.connectionId,
        });
        expect(decision.action === "block").toBe(otherReads === "never");
        expect(
          decision.action !== "block" && decision.requireApproval === true,
        ).toBe(otherReads === "ask");
        // And the screen says what the gateway does.
        const shown = servicePermissionsFrom(
          { table: "connection", id: TARGET.connectionId, provider: "linear" },
          stored.map((row) => ({
            action: row.action,
            requireApproval: row.requireApproval,
            targets: row.targets.map((target) => ({
              kind: "connection",
              secretId: null,
              appConnectionId: TARGET.connectionId,
              appTools: "tools" in target ? (target.tools ?? []) : [],
              method: "method" in target ? target.method : null,
            })),
          })),
        );
        expect(shown.tools.find((t) => t.tool === "download_file")?.level).toBe(
          otherReads,
        );
      }
    },
  );
});

describe("every app: a request two tools describe gets the narrowest one's level", () => {
  const apps = getAppPermissionDefinitions().map((d) => d.provider);

  /**
   * Each request more than one tool describes, with the tools no other of
   * them is narrower than. Two or more of those: nothing tells them apart.
   */
  const shared = (provider: string) => {
    const ids = [...toolClassesOf(provider).keys()];
    const { narrower } = toolOverlapOf(provider);
    const requests = new Map(
      (getAppPermissionDefinition(provider)?.groups ?? [])
        .flatMap((group) => group.tools)
        .flatMap((tool) => samplesOf(provider, tool))
        .map((request) => [JSON.stringify(request), request]),
    );
    return [...requests.values()]
      .map((request) => ({
        request,
        tools: ids.filter((id) =>
          appTargetMatches(request, provider, [id], null, true),
        ),
      }))
      .filter(({ tools }) => tools.length > 1)
      .map(({ request, tools }) => ({
        request,
        narrowest: tools.filter(
          (tool) => !tools.some((other) => narrower(other, tool)),
        ),
      }));
  };

  /** One level, and where the app takes two, each side set apart. */
  const bases = (provider: string): Omit<PermissionWrite, "tools">[] =>
    PERMISSION_LEVELS.flatMap((service) => [
      { service },
      ...(otherSplitOf({ table: "connection", id: "c", provider })
        ? PERMISSION_LEVELS.filter((other) => other !== service).flatMap(
            (other) => [
              { service, otherReads: other },
              { service, otherWrites: other },
            ],
          )
        : []),
    ]);

  it("finds such requests in many apps", () => {
    expect(apps.filter((app) => shared(app).length > 0).length).toBeGreaterThan(
      40,
    );
  });

  it.each(apps)("%s", (provider) => {
    const requests = shared(provider);
    const wrong: string[] = [];
    // One tool at one level and every other tool at another, each way.
    for (const one of new Set(requests.flatMap((r) => r.narrowest))) {
      const its = requests.filter((r) => r.narrowest.includes(one));
      for (const level of PERMISSION_LEVELS) {
        for (const rest of PERMISSION_LEVELS) {
          const tools = levels(provider, rest, { [one]: level });
          for (const base of bases(provider)) {
            const decided = decider(provider, short({ ...base, tools }));
            for (const { request, narrowest } of its) {
              const expected =
                narrowest.length > 1 && STRICTNESS[rest] > STRICTNESS[level]
                  ? rest
                  : level;
              const got = decided(request);
              if (got === expected) continue;
              wrong.push(
                `${request.method} ${request.host}${request.path}: ${one} at ${level}, the rest at ${rest}, ${JSON.stringify(base)}: got ${got}`,
              );
            }
          }
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it.each(apps)("%s: a save reads back as it was sent", (provider) => {
    const service = { table: "connection", id: "c", provider } as const;
    const names = [...toolClassesOf(provider).keys()];
    const write: PermissionWrite = {
      service: "ask",
      tools: names.map((tool, i) => ({
        tool,
        level: PERMISSION_LEVELS[i % 3] ?? "ask",
      })),
    };
    const read = servicePermissionsFrom(
      service,
      permissionRowsOf(service, short(write)).map((row) => ({
        action: row.level === "never" ? "block" : "allow",
        requireApproval: row.level === "ask",
        targets: [
          {
            kind: "connection",
            secretId: null,
            appConnectionId: service.id,
            appTools: row.tools,
            method: row.method,
          },
        ],
      })),
    );
    expect(read.tools.map(({ tool, level }) => ({ tool, level }))).toEqual(
      write.tools,
    );
  });
});
