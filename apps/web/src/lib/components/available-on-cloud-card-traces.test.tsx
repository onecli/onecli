// @vitest-environment jsdom
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AvailableOnCloudCard } from "@/lib/components/available-on-cloud-card";
import {
  GroupsScreen,
  MembersScreen,
  SignInScreen,
} from "@/private-fallback/settings";
import { VaultPeople } from "@/private-fallback/vault-people";
import { PlanScreen } from "@/private-fallback/plans-server";

/**
 * The card's text ships in the public build, so every caller's rendered
 * text must pass the trace check. Copies of the repo without the check skip.
 */
const CHECK_PATH = join(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "..",
  "..",
  "cloud-scripts",
  "enterprise-traces.mjs",
);
const inCloudRepo = existsSync(CHECK_PATH);

/** Runs the check in plain node, since it locates itself through
 * import.meta, which jsdom does not provide. */
const tracesIn = (text: string): { kinds: string[] }[] =>
  JSON.parse(
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const { tracesIn } = await import(${JSON.stringify(pathToFileURL(CHECK_PATH).href)});
         let s = ""; for await (const c of process.stdin) s += c;
         process.stdout.write(JSON.stringify(tracesIn(s)));`,
      ],
      { input: text, encoding: "utf8" },
    ),
  );

const RENDERS: [string, () => React.ReactElement][] = [
  [
    "the card, every slot filled",
    () => (
      <AvailableOnCloudCard title="A page" points={["one", "two"]}>
        A line.
      </AvailableOnCloudCard>
    ),
  ],
  ["members", () => <MembersScreen orgId="org-a" />],
  ["groups", () => <GroupsScreen orgId="org-a" />],
  ["sign-in", () => <SignInScreen orgId="org-a" />],
  ["vault people", () => <VaultPeople vaultId="v-1" />],
  ["plan and usage", () => <PlanScreen />],
];

afterEach(cleanup);

describe.skipIf(!inCloudRepo)("AvailableOnCloudCard trace check", () => {
  it.each(RENDERS)("%s renders no trace", (_name, make) => {
    const { container } = render(make());
    const text = [
      container.textContent ?? "",
      ...[...container.querySelectorAll("a")].map((a) => a.href),
    ].join("\n");
    expect(text).toContain("Available on OneCLI Cloud");
    expect(tracesIn(text)).toEqual([]);
  });

  it("flags a trace word", () => {
    // Joined at runtime so this file does not count as a trace itself.
    const word = ["Bill", "ing"].join("");
    const { container } = render(
      <AvailableOnCloudCard title={word}>A line.</AvailableOnCloudCard>,
    );
    expect(tracesIn(container.textContent ?? "")).not.toEqual([]);
  });
});
