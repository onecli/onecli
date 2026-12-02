type Db = typeof import("@onecli/db").db;

/**
 * Holds a vault's policy lock from another connection for `ms`, as a slow
 * writer on the same vault would. Resolves once the lock is held, with a
 * promise that settles when it is let go.
 *
 * A write that takes the same lock then waits inside its own transaction,
 * so the test sees what a transaction that outlasts Prisma's five seconds
 * does, with no change to the code under test.
 */
export const holdVaultLock = async (
  db: Db,
  workspaceId: string,
  ms: number,
): Promise<{ released: Promise<void> }> => {
  const { lockScope } = await import("../services/policy-service");
  let held = (): void => {};
  const taken = new Promise<void>((resolve) => {
    held = resolve;
  });
  const released = db.$transaction(
    async (tx) => {
      await lockScope(tx, { scope: "workspace", workspaceId });
      held();
      await new Promise((resolve) => setTimeout(resolve, ms));
    },
    { timeout: ms + 20_000, maxWait: 10_000 },
  );
  await taken;
  return { released };
};
