/**
 * Makes an audit row impossible to write, for a proof that a write and its
 * audit row are one transaction: with the row refused, the write is gone.
 *
 * A trigger refuses every insert into `audit_logs` of a row `condition` is
 * true for (SQL over `NEW`, written by the suite, never from input). It is
 * made and dropped here, so no later case meets it. The pg suites run one
 * file at a time, so no other suite writes while it stands.
 *
 * It imports no database client: the suite passes its own.
 */

interface RawDb {
  $executeRawUnsafe: (query: string) => Promise<unknown>;
}

/**
 * @param name a trigger name no other suite uses
 * @param condition SQL over `NEW`, such as `NEW.vault_id = 'proof-vault'`
 */
export const whileRefusingAuditRows = async <T>(
  db: RawDb,
  name: string,
  condition: string,
  work: () => Promise<T>,
): Promise<T> => {
  try {
    await db.$executeRawUnsafe(
      `CREATE OR REPLACE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$
       BEGIN
         IF ${condition} THEN RAISE EXCEPTION 'refused by the test'; END IF;
         RETURN NEW;
       END $$`,
    );
    await db.$executeRawUnsafe(
      `CREATE OR REPLACE TRIGGER ${name} BEFORE INSERT ON audit_logs
       FOR EACH ROW EXECUTE FUNCTION ${name}()`,
    );
    return await work();
  } finally {
    await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${name} ON audit_logs`);
    await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${name}()`);
  }
};
