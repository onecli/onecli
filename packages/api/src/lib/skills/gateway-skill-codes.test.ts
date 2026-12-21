import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SKILL_FILES, getGatewaySkill } from "./gateway-skill";

/**
 * The gateway answers an agent with an `error` code, written in Rust. The
 * gateway skill is where an agent reads what each code means and what to do
 * about it, written here. Nothing ties the two, so a code added to the
 * gateway goes unexplained, and a code removed from it stays in the skill.
 *
 * This reads the codes from the Rust source (no second list) and holds the
 * skill's "When a Request Fails" section to them, both ways.
 *
 * What counts as the gateway's: every `"error": "<code>"` and every
 * `ERROR_...` constant of the proxy crate, tests left out. Its limits:
 * a code that only exists at run time (a provider's hint, a usage limit the
 * hosted build words) has no constant to read, and the gateway's own routes
 * for the API (the server crate) do not answer an agent.
 *
 * Two more codes are an agent's to read, and they come from the API: what
 * a session's own token is told when the session is over or paused. They
 * are read from the door that answers them (`lib/openapi/route.ts`), again
 * with no second list.
 */

const PROXY = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../../../../apps/gateway/crates/proxy/src",
);

const rustFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return rustFiles(path);
    // A whole file of tests (`pg_tests.rs`) is named so.
    if (!entry.name.endsWith(".rs") || /tests?\.rs$/.test(entry.name))
      return [];
    return [path];
  });

/** A Rust file without its `#[cfg(test)] mod ... { }` blocks. */
const withoutTests = (source: string): string => {
  let rest = source;
  for (;;) {
    const found =
      /^[ \t]*#\[cfg\(test\)\]\s*\n[ \t]*(?:pub(?:\([a-z]+\))? )?mod \w+\s*\{/m.exec(
        rest,
      );
    if (!found) return rest;
    let at = found.index + found[0].length;
    for (let depth = 1; at < rest.length && depth > 0; at += 1) {
      if (rest[at] === "{") depth += 1;
      else if (rest[at] === "}") depth -= 1;
    }
    rest = rest.slice(0, found.index) + rest.slice(at);
  }
};

/** The codes one Rust source answers with. */
const codesOf = (source: string): string[] => {
  const live = withoutTests(source);
  return [
    ...live.matchAll(/"error":\s*"([a-z][a-z0-9_]*)"/g),
    ...live.matchAll(/\bconst ERROR_\w+: &str = "([a-z][a-z0-9_]*)";/g),
  ].map((match) => match[1] ?? "");
};

const SESSION_DOOR = join(
  dirname(fileURLToPath(import.meta.url)),
  "../openapi/route.ts",
);

/** The codes the API's session door answers a session's own token with. */
const sessionDoorCodesOf = (source: string): string[] =>
  [...source.matchAll(/errorResponse\(\s*c,\s*"(session_[a-z_]+)"/g)].map(
    (match) => match[1] ?? "",
  );

/** The section of the skill that explains the gateway's errors. */
const failureSection = (skill: string): string => {
  const start = skill.indexOf("## When a Request Fails");
  const end = skill.indexOf("\n## ", start + 1);
  return skill.slice(start, end < 0 ? undefined : end).replace(/\s+/g, " ");
};

const CODE = "`([a-z][a-z0-9_]*)`";
const STATUS = "(?: \\(\\d{3}(?: or \\d{3})?\\))?";
/** A code the section explains: "`code` (403) means", "`a` and `b` are". */
const EXPLAINED = new RegExp(
  `${CODE}${STATUS} (?=means\\b|ends\\b|are\\b|and \`[a-z][a-z0-9_]*\`${STATUS} (?:means|are)\\b)`,
  "g",
);

const explainedIn = (section: string): string[] =>
  [...section.matchAll(EXPLAINED)].map((match) => match[1] ?? "");

const sorted = (codes: Iterable<string>): string[] =>
  [...new Set(codes)].sort();

describe("the readers find what they are written for", () => {
  it("reads literals and constants, and skips a test module", () => {
    const source = [
      'pub const ERROR_ONE: &str = "one_code";',
      'fn answer() { json!({ "error": "two_code", "message": "x" }) }',
      'fn other() { json!({ "error": ERROR_ONE }) }',
      "#[cfg(test)]",
      "mod tests {",
      '    fn t() { if x { json!({ "error": "only_in_a_test" }) } }',
      "}",
      'fn after() { json!({ "error": "three_code" }) }',
    ].join("\n");
    expect(sorted(codesOf(source))).toEqual([
      "one_code",
      "three_code",
      "two_code",
    ]);
  });

  it("reads the codes a section explains, and not the fields it names", () => {
    const section = failureSection(
      [
        "## Before",
        "`not_here` means nothing.",
        "## When a Request Fails",
        "- `one_code` ends only that request. `reason=declined` means no.",
        "- `two_code` and `three_code` are blocks.",
        "- `four_code` (421) means the host is wrong. See `services[].host`.",
        "- `five_code` (407 or 401) means plain http, and `six_code` (400)",
        "  means a bad target. Show the `manage_url`.",
        "- `seven_code` and `eight_code` (502) are the gateway's own.",
        "## After",
        "A `connect_url` already means the app is built in.",
      ].join("\n"),
    );
    expect(explainedIn(section)).toEqual([
      "one_code",
      "two_code",
      "three_code",
      "four_code",
      "five_code",
      "six_code",
      "seven_code",
      "eight_code",
    ]);
  });
});

describe("the gateway skill and the gateway's error codes", () => {
  const files = rustFiles(PROXY);
  const gateway = sorted(
    files.flatMap((file) => codesOf(readFileSync(file, "utf8"))),
  );

  it("finds the gateway's codes in its source", () => {
    // A move of the crate or a new way to write an answer would leave this
    // test reading nothing, and passing.
    expect(files.map((file) => relative(PROXY, file))).toContain("response.rs");
    expect(gateway.length).toBeGreaterThan(20);
    expect(gateway).toContain("no_service");
    expect(gateway).toContain("blocked_by_policy");
  });

  const sessionDoor = sorted(
    sessionDoorCodesOf(readFileSync(SESSION_DOOR, "utf8")),
  );

  it("finds the two codes the API tells a session's own token", () => {
    expect(sessionDoor).toEqual(["session_over", "session_paused"]);
  });

  it.each([undefined, "claude", "hermes"])(
    "explains every code the gateway answers with, and no other (%s)",
    (agent) => {
      const explained = sorted(
        explainedIn(failureSection(getGatewaySkill(agent))),
      );
      expect(
        sessionDoor.filter((code) => !explained.includes(code)),
        'The API answers a session\'s own token with these, and the skill does not explain them. Add each to "When a Request Fails" in gateway-skill.ts.',
      ).toEqual([]);
      expect(
        gateway.filter((code) => !explained.includes(code)),
        'The gateway answers with these, and the skill does not explain them. Add each to "When a Request Fails" in gateway-skill.ts: what it means, the fields it carries, what the agent does.',
      ).toEqual([]);
      expect(
        explained.filter(
          (code) => !gateway.includes(code) && !sessionDoor.includes(code),
        ),
        "The skill explains these, and neither the gateway nor the API's session door answers with them. Take them out of gateway-skill.ts.",
      ).toEqual([]);
    },
  );

  it("explains the same codes in the onecli skill's errors.md", () => {
    // One text, two ways to it: an agent with the `onecli` skill reads the
    // codes in this file, and one with an older CLI's copy in that copy.
    expect(
      sorted(explainedIn(failureSection(SKILL_FILES["errors.md"]))),
    ).toEqual(sorted(explainedIn(failureSection(getGatewaySkill()))));
  });
});
