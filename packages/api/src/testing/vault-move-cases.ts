/**
 * The vault move's decided cases, written as a file both evaluators read.
 *
 * `move.pg.test.ts` decides a fixed set of requests for every agent, before
 * and after the move, with the readers' own evaluator. Each distinct one is a
 * case here: the rule set that was evaluated, the request, and the decision.
 * The gateway's `corpus_test.rs` reads the same file and runs every case
 * through its own evaluator, so the two cannot drift apart unseen.
 *
 * The file is checked in. On every whole run the move test compares it with
 * what it decided, and decides every case in it again. To write it again
 * after a change to the move test's seeds:
 *
 *   VAULT_MOVE_CASES_WRITE=1 POLICY_PROOF_DATABASE_URL=<url> \
 *     pnpm exec vitest run --project pg src/services/vault-move/move.pg.test.ts
 *
 * The database gives two things that differ between runs. Generated ids (a
 * new vault, its profile) are renamed `id-1`, `id-2` in a fixed order. And
 * the move gives rules that shared a priority their new places in the order
 * of their generated ids, so the same rules carry other priority numbers in
 * another run. The decisions do not change with it (measured: the same
 * distinct cases in every run and in both lanes once the numbers are left
 * out). So the comparison with the file leaves priority numbers out, and the
 * file keeps the numbers of the run that wrote it: two writes can differ in
 * those numbers and in nothing else.
 *
 * Rules, identities and targets are stored sorted by content. Reordering
 * rules that share a priority could change which one wins, so every stored
 * case is decided again and must give the decision the test got. A case
 * that does not is a decision that hangs on a random id, and recording it
 * throws.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type {
  Decision,
  NewIdentity,
  NewRule,
  NewTarget,
  PolicyRequest,
} from "../services/policy-translation/types";

/** The file's shape. A case names its rule set by position in `ruleSets`. */
export interface MoveCasesFile {
  ruleSets: NewRule[][];
  cases: {
    name: string;
    ruleSet: number;
    request: PolicyRequest;
    expected: Decision;
  }[];
}

const CASES_PATH = fileURLToPath(
  new URL(
    "../services/policy-translation/corpus/vault-move-cases.json",
    import.meta.url,
  ),
);

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

type Swap = (text: string) => string;

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const swapIdentity = (i: NewIdentity, swap: Swap): NewIdentity =>
  i.type === "unresolved" ? i : { ...i, id: swap(i.id) };

const swapTarget = (t: NewTarget, swap: Swap): NewTarget =>
  t.kind === "connection" ? { ...t, connectionId: swap(t.connectionId) } : t;

/** One rule with its ids swapped and its identities and targets in a fixed
 * order (neither order changes what the rule matches). */
const swapRule = (rule: NewRule, swap: Swap): NewRule => ({
  ...rule,
  name: swap(rule.name),
  identities: rule.identities
    .map((i) => swapIdentity(i, swap))
    .sort((a, b) => byText(JSON.stringify(a), JSON.stringify(b))),
  targets: rule.targets
    .map((t) => swapTarget(t, swap))
    .sort((a, b) => byText(JSON.stringify(a), JSON.stringify(b))),
});

const swapRequest = (request: PolicyRequest, swap: Swap): PolicyRequest => ({
  ...request,
  agentId: swap(request.agentId),
  ...(request.userIds
    ? { userIds: request.userIds.map(swap).sort(byText) }
    : {}),
  ...(request.groupIds
    ? { groupIds: request.groupIds.map(swap).sort(byText) }
    : {}),
  ...(request.profileId !== undefined
    ? { profileId: swap(request.profileId) }
    : {}),
  ...(request.winningConnectionId !== undefined
    ? { winningConnectionId: swap(request.winningConnectionId) }
    : {}),
});

/**
 * A case in its stored form. Ids are numbered from the request first, then
 * from the rules in their sorted order. The sort key hides every id not yet
 * numbered and every priority number, so the order never hangs on a value
 * that differs between runs.
 */
export const storedCase = (
  rules: NewRule[],
  request: PolicyRequest,
): { rules: NewRule[]; request: PolicyRequest } => {
  const names = new Map<string, string>();
  const number: Swap = (text) =>
    text.replace(UUID, (id) => {
      const known = names.get(id);
      if (known !== undefined) return known;
      const next = `id-${String(names.size + 1)}`;
      names.set(id, next);
      return next;
    });
  const hide: Swap = (text) =>
    text.replace(UUID, (id) => names.get(id) ?? "id-?");

  const storedRequest = swapRequest(request, number);
  const ordered = rules
    .map((rule) => ({
      rule,
      key: JSON.stringify(swapRule({ ...rule, priority: 0 }, hide)),
    }))
    .sort((a, b) => byText(a.key, b.key));
  return {
    rules: ordered.map(({ rule }) => swapRule(rule, number)),
    request: storedRequest,
  };
};

/** A case as the comparison sees it: everything but the priority numbers. */
const content = (
  rules: NewRule[],
  request: PolicyRequest,
  expected: Decision,
): string =>
  JSON.stringify([
    rules.map((r) => ({ ...r, priority: 0 })),
    request,
    expected,
  ]);

/** Every case of a file as the comparison sees it, sorted. */
export const moveCaseContents = (file: MoveCasesFile): string[] =>
  file.cases
    .map((c) => content(file.ruleSets[c.ruleSet] ?? [], c.request, c.expected))
    .sort(byText);

/** Collects the distinct cases one run of the move test decides. */
export const createMoveCaseRecorder = (
  evaluate: (rules: NewRule[], request: PolicyRequest) => Decision,
) => {
  const decided = new Map<
    string,
    { name: string; rules: string; request: PolicyRequest; expected: Decision }
  >();
  return {
    /** Record one decision under the running test's name. */
    record: (
      testName: string | undefined,
      rules: NewRule[],
      request: PolicyRequest,
      expected: Decision,
    ): void => {
      const stored = storedCase(rules, request);
      const again = evaluate(stored.rules, stored.request);
      if (JSON.stringify(again) !== JSON.stringify(expected)) {
        throw new Error(
          `move case: the stored form decides ${JSON.stringify(again)}, the test decided ${JSON.stringify(expected)} (${testName ?? "outside a test"}). The decision hangs on the order of rules that share a priority.`,
        );
      }
      const rulesText = JSON.stringify(stored.rules);
      const key = content(stored.rules, stored.request, expected);
      if (decided.has(key)) return;
      decided.set(key, {
        // The first test that decided it, without the suite's own title.
        name: (testName ?? "outside a test").replace(/^.* > /, ""),
        rules: rulesText,
        request: stored.request,
        expected,
      });
    },
    /** What this run decided, as the file holds it: sorted by content. */
    file: (): MoveCasesFile => {
      const all = [...decided.entries()]
        .sort(([a], [b]) => byText(a, b))
        .map(([, c]) => c);
      const sets = [...new Set(all.map((c) => c.rules))];
      return {
        // JSON boundary: each text is a rule set this module serialized.
        ruleSets: sets.map((text): NewRule[] => JSON.parse(text)),
        cases: all.map((c) => ({
          name: c.name,
          ruleSet: sets.indexOf(c.rules),
          request: c.request,
          expected: c.expected,
        })),
      };
    },
  };
};

/** True when this run is asked to write the file instead of checking it. */
export const moveCasesWriteRequested = (): boolean =>
  process.env.VAULT_MOVE_CASES_WRITE === "1";

export const writeMoveCases = (file: MoveCasesFile): void => {
  writeFileSync(CASES_PATH, `${JSON.stringify(file, null, 1)}\n`);
};

/** The checked-in file. JSON boundary: the move test compares it whole and
 * both evaluators decide it, so a wrong shape fails there. */
export const readMoveCases = (): MoveCasesFile =>
  JSON.parse(readFileSync(CASES_PATH, "utf8"));
