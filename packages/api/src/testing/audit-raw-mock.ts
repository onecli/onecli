/**
 * Unit-test seam for the audit write. The audit service writes through one
 * `$executeRaw` statement (the ownership check rides in it). Suites that
 * mock `@onecli/db` and assert on `auditLog.create({ data })` pass
 * `$executeRaw: auditRawAsCreate(theirCreateMock)`: the bound values are
 * mapped back to the old `{ data }` shape, so their assertions stay as they
 * are (a row with no metadata reads `null`). It imports nothing, so a
 * hoisted `vi.mock` factory may use it. The mock always "owns" the ids (it answers 1 row); the real check is
 * proven on PostgreSQL (`audit-ownership.pg.test.ts`). So is the
 * organization a vault-only row stores: the mock maps the values as bound,
 * and such a row reads with no `organizationId` here.
 */
export const auditRawAsCreate =
  (create: (args: { data: Record<string, unknown> }) => unknown) =>
  async (strings: TemplateStringsArray, ...values: unknown[]) => {
    if (!strings.join("?").includes("INSERT INTO audit_logs")) return 0;
    const [
      ,
      workspaceId,
      organizationId, // the vault again, in the COALESCE that fills the organization
      ,
      userId,
      userEmail,
      action,
      resource,
      status,
      source,
      metadata,
    ] = values;
    const parsed: unknown =
      typeof metadata === "string" ? JSON.parse(metadata) : null;
    await create({
      data: {
        ...(workspaceId === null ? {} : { workspaceId }),
        ...(organizationId === null ? {} : { organizationId }),
        userId,
        userEmail,
        action,
        resource,
        status,
        source,
        metadata: parsed,
      },
    });
    return 1;
  };

/**
 * The `{ data }` rows a create mock saw that are NOT failure rows: what a
 * refused request must leave empty. A 401, 403 or 404 on a
 * route with a path id writes one `failure` row (`middleware/failure-audit`).
 */
export const successRows = (calls: unknown[][]): unknown[] =>
  calls.filter((call) => {
    const arg = call[0] as { data?: { status?: unknown } } | undefined;
    return arg?.data?.status !== "failure";
  });

/**
 * A `db` mock's `$transaction` for code under `withAuditTx`: the callback
 * gets `self` (the mock db) as its transaction client, so the service's
 * calls and the audit insert land on the same mocks. Array transactions
 * resolve their entries.
 */
export const mockTransaction =
  (self: () => unknown) =>
  async (arg: unknown): Promise<unknown> =>
    typeof arg === "function"
      ? (arg as (tx: unknown) => Promise<unknown>)(self())
      : Promise.all(arg as unknown[]);
