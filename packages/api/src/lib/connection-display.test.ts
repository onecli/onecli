import { describe, expect, it } from "vitest";
import {
  DATABASE_TLS_TAGS,
  connectFieldValues,
  connectionTags,
  connectsAsSuperuser,
  databaseConnectionUrl,
  databaseTlsModeFromTags,
  displayConnectionLabel,
  extractConnectedWith,
  extractDatabaseTarget,
  extractKeyId,
  extractKeyOwner,
  findConfirmedDuplicateConnection,
  findDuplicateConnection,
  newKeyConnectionLabel,
  parseLegacyDatabaseName,
  reconnectLabel,
  shortDatabaseServer,
} from "./connection-display";

describe("reconnectLabel", () => {
  const alice = { email: "alice@example.com" };
  const bob = { email: "bob@example.com" };

  it("follows the account when the label is the provider's name for it", () => {
    expect(
      reconnectLabel({ label: "alice@example.com", metadata: alice }, bob),
    ).toBe("bob@example.com");
  });

  it("keeps a name the user chose", () => {
    expect(reconnectLabel({ label: "Work mail", metadata: alice }, bob)).toBe(
      "Work mail",
    );
  });

  // A key connected before was named "API Key" when its provider named no
  // account. Reconnected, it takes its app's name, as a new key would.
  it("renames an older 'API Key' key after its app on reconnect", () => {
    const placeholder = { name: "API Key" };
    expect(
      reconnectLabel(
        { label: "API Key", metadata: placeholder },
        {
          name: "Cloudflare",
        },
      ),
    ).toBe("Cloudflare");
    // Renamed by someone, it keeps that name.
    expect(
      reconnectLabel(
        { label: "Prod zone", metadata: placeholder },
        {
          name: "Cloudflare",
        },
      ),
    ).toBe("Prod zone");
  });

  it("keeps the label when the reconnect carries no identity", () => {
    expect(
      reconnectLabel(
        { label: "alice@example.com", metadata: alice },
        undefined,
      ),
    ).toBe("alice@example.com");
    expect(reconnectLabel({ label: "Work mail", metadata: alice }, {})).toBe(
      "Work mail",
    );
  });

  it("names an unlabeled connection after the account", () => {
    expect(reconnectLabel({ label: null, metadata: null }, bob)).toBe(
      "bob@example.com",
    );
  });

  it("treats stored metadata of any other JSON shape as no identity", () => {
    // A label with no recorded identity behind it was the user's choice.
    for (const metadata of [null, "x", 3, ["alice@example.com"]]) {
      expect(reconnectLabel({ label: "Ops", metadata }, bob)).toBe("Ops");
    }
  });
});

describe("connectionTags", () => {
  it("reads string tags and drops anything else", () => {
    expect(connectionTags({ tags: ["web", 3, "api", null] })).toEqual([
      "web",
      "api",
    ]);
  });

  it("is empty for metadata without tags or of another shape", () => {
    for (const metadata of [null, undefined, "tags", [], { tags: "web" }]) {
      expect(connectionTags(metadata)).toEqual([]);
    }
  });
});

describe("connectsAsSuperuser", () => {
  it("is true only when the gateway recorded a superuser login", () => {
    expect(connectsAsSuperuser({ superuser: true })).toBe(true);
    for (const metadata of [
      null,
      undefined,
      {},
      { superuser: false },
      { superuser: "true" },
      [true],
    ]) {
      expect(connectsAsSuperuser(metadata)).toBe(false);
    }
  });
});

describe("database targets", () => {
  const target = {
    host: "db.example.com",
    port: 5432,
    database: "app",
    username: "agent",
  };
  const conn = (label: string, t?: typeof target) => ({
    label,
    metadata: t ? { name: t.database, target: t } : { name: label },
  });

  it("names the server short and keeps the full string to copy", () => {
    const managed = {
      ...target,
      host: "orders-prod.abc123xyz.eu-west-1.example.com",
    };
    expect(shortDatabaseServer(managed)).toBe("orders-prod");
    expect(shortDatabaseServer({ ...target, port: 6543 })).toBe("db:6543");
    expect(shortDatabaseServer({ ...target, host: "10.0.0.5" })).toBe(
      "10.0.0.5",
    );
    expect(databaseConnectionUrl(managed)).toBe(
      "postgresql://agent@orders-prod.abc123xyz.eu-west-1.example.com:5432/app",
    );
    expect(databaseConnectionUrl({ ...target, host: "::1" })).toBe(
      "postgresql://agent@[::1]:5432/app",
    );
  });

  it("shortens only a generated legacy `db on host` label", () => {
    const legacy = "orders on orders-prod.abc123xyz.example.com";
    expect(displayConnectionLabel(legacy, { name: legacy })).toBe("orders");
    // A name the user typed is theirs, even if it has " on " in it.
    expect(displayConnectionLabel("Sales on prod", { name: "app" })).toBe(
      "Sales on prod",
    );
    expect(displayConnectionLabel(null, {})).toBeNull();
    expect(parseLegacyDatabaseName("orders on db.example.com")).toEqual({
      database: "orders",
      host: "db.example.com",
    });
    expect(parseLegacyDatabaseName("orders on 10.0.0.5")).toEqual({
      database: "orders",
      host: "10.0.0.5",
    });
    // Not a host the connect form could have stored, or a name a user typed.
    for (const name of [
      "orders",
      "Sales on prod",
      "Sales on Q3 (prod)",
      "a on b/c",
      42,
    ])
      expect(parseLegacyDatabaseName(name)).toBeNull();
  });

  it("reads a TLS mode back from the tag it was saved with", () => {
    for (const mode of ["verify-full", "require", "disable"] as const)
      expect(databaseTlsModeFromTags([DATABASE_TLS_TAGS[mode]])).toBe(mode);
    expect(databaseTlsModeFromTags([])).toBeNull();
    expect(databaseTlsModeFromTags(["repo-a"])).toBeNull();
  });

  it("ignores malformed metadata", () => {
    expect(extractDatabaseTarget({ target: { host: "h" } })).toBeNull();
    expect(extractDatabaseTarget(null)).toBeNull();
    expect(extractDatabaseTarget({ target })).toEqual(target);
  });

  it("matches a database by login, never by its shared short name", () => {
    const other = { ...target, host: "other.example.com" };
    const existing = [conn("app", other), conn("app", target)];
    expect(
      findDuplicateConnection(existing, "app", { name: "app", target }),
    ).toBe(existing[1]);
    expect(
      findDuplicateConnection([conn("app", other)], "app", {
        name: "app",
        target,
      }),
    ).toBeUndefined();
  });

  it("keeps label matching for every other app", () => {
    const existing = [conn("a@x.com"), conn("b@x.com")];
    expect(findDuplicateConnection(existing, "B@x.com", {})).toBe(existing[1]);
    expect(findDuplicateConnection(existing, null, {})).toBe(existing[0]);
  });
});

describe("a connection that records which key it holds", () => {
  const key = (label: string, keyId: string) => ({
    label,
    metadata: { name: "AWS", keyId },
  });
  /** As AWS connections were saved before the key id had its own field. */
  const older = (maskedKeyId: string) => ({
    label: maskedKeyId,
    metadata: { name: "AWS (us-east-1)", username: maskedKeyId },
  });

  it("reads the key id from its field, or from an older row's username", () => {
    expect(extractKeyId({ name: "AWS", keyId: "AKIA...MPLE" })).toBe(
      "AKIA...MPLE",
    );
    expect(extractKeyId(older("AKIA...MPLE").metadata)).toBe("AKIA...MPLE");
    // An account's username is not a key id.
    expect(extractKeyId({ username: "sam@acme.com" })).toBeNull();
    expect(extractKeyId(null)).toBeNull();
  });

  it("is the same connection only when it is the same key, whatever its name", () => {
    const existing = [key("AWS", "AKIA...AAAA"), older("AKIA...BBBB")];
    const again = { name: "AWS", keyId: "AKIA...BBBB" };
    expect(findDuplicateConnection(existing, "AWS", again)).toBe(existing[1]);
    // Another key of the same name is kept beside the first, not over it.
    const another = { name: "AWS", keyId: "AKIA...CCCC" };
    expect(findDuplicateConnection(existing, "AWS", another)).toBeUndefined();
  });

  it("says whose key it is only for a connection that records a key id", () => {
    expect(
      extractKeyOwner({
        keyId: "AKIA...MPLE",
        accountId: "123456789012",
        iamUser: "dana",
      }),
    ).toEqual({ account: "123456789012", user: "dana" });
    expect(extractKeyOwner({ keyId: "AKIA...MPLE" })).toEqual({
      account: null,
      user: null,
    });
    // Another app's own account id is not a key's owner.
    expect(extractKeyOwner({ accountId: "acct_1Example" })).toEqual({
      account: null,
      user: null,
    });
    expect(extractKeyOwner(null)).toEqual({ account: null, user: null });
  });

  it("tells two keys that share a masked id apart by their whole ids", () => {
    const whole = (accessKeyId: string) => ({
      label: "AWS",
      metadata: { name: "AWS", keyId: "AKIA...MPLE", accessKeyId },
    });
    const first = whole("AKIAIOSFODNN7EXAMPLE");
    // Another key, the same first and last four characters.
    const other = {
      name: "AWS",
      keyId: "AKIA...MPLE",
      accessKeyId: "AKIAI44QH8DHBEXAMPLE",
    };
    expect(findDuplicateConnection([first], "AWS", other)).toBeUndefined();
    // The same key again is its own connection.
    const again = {
      name: "AWS",
      keyId: "AKIA...MPLE",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
    };
    expect(findDuplicateConnection([first], "AWS", again)).toBe(first);
    // A connection saved before the whole id was recorded is told by its
    // masked one.
    const before = {
      label: "AWS",
      metadata: { name: "AWS", keyId: "AKIA...MPLE" },
    };
    expect(findDuplicateConnection([before], "AWS", again)).toBe(before);
  });

  it("gives a second key a name of its own", () => {
    const existing = [key("AWS", "AKIA...AAAA"), key("AWS 2", "AKIA...BBBB")];
    const another = { name: "AWS", keyId: "AKIA...CCCC" };
    expect(newKeyConnectionLabel([], "AWS", another)).toBe("AWS");
    expect(newKeyConnectionLabel(existing, "AWS", another)).toBe("AWS 3");
    expect(newKeyConnectionLabel(existing, "production", another)).toBe(
      "production",
    );
    // Any other connection's label is settled as before.
    expect(newKeyConnectionLabel(existing, "AWS", { name: "AWS" })).toBe(
      undefined,
    );
  });

  it("takes the app's name when an older row's key is entered again", () => {
    const row = older("AKIA...MPLE");
    expect(reconnectLabel(row, { name: "AWS", keyId: "AKIA...MPLE" })).toBe(
      "AWS",
    );
    // A name the person chose stays.
    expect(
      reconnectLabel(
        { ...row, label: "production" },
        { name: "AWS", keyId: "AKIA...MPLE" },
      ),
    ).toBe("production");
  });
});

describe("a masked key id match is confirmed before it counts", () => {
  // AWS's documented example key ids, built in parts. They share their
  // first and last four characters, so their masked ids are the same.
  const FIRST = ["AKIA", "IOSFODNN7", "EXAMPLE"].join("");
  const OTHER = ["AKIA", "I44QH8DHB", "EXAMPLE"].join("");
  const connect = (accessKeyId: string) => ({
    name: "AWS",
    keyId: "AKIA...MPLE",
    accessKeyId,
  });
  /** Saved before the whole id was recorded: the masked id alone. */
  const before = (id: string) => ({
    id,
    label: "AKIA...MPLE",
    metadata: { name: "AWS (us-east-1)", username: "AKIA...MPLE" },
  });
  /** Says which connections hold which key, and records what it was asked. */
  const holder = (held: Record<string, string>) => {
    const asked: [string, string][] = [];
    return {
      asked,
      holdsSameKey: async (connection: { id: string }, keyId: string) => {
        asked.push([connection.id, keyId]);
        return held[connection.id] === keyId;
      },
    };
  };

  it("another key with the same masked id does not replace an older connection", async () => {
    const older = before("c1");
    const { asked, holdsSameKey } = holder({ c1: FIRST });
    expect(
      await findConfirmedDuplicateConnection(
        [older],
        "AWS",
        connect(OTHER),
        holdsSameKey,
      ),
    ).toBeUndefined();
    expect(asked).toEqual([["c1", OTHER]]);
    // The unconfirmed match is what this guards.
    expect(findDuplicateConnection([older], "AWS", connect(OTHER))).toBe(older);
  });

  it("the same key again lands on its older connection", async () => {
    const older = before("c1");
    const { holdsSameKey } = holder({ c1: FIRST });
    expect(
      await findConfirmedDuplicateConnection(
        [older],
        "AWS",
        connect(FIRST),
        holdsSameKey,
      ),
    ).toBe(older);
  });

  it("tries the next older connection when the first holds another key", async () => {
    const one = before("c1");
    const two = before("c2");
    const { asked, holdsSameKey } = holder({ c1: OTHER, c2: FIRST });
    expect(
      await findConfirmedDuplicateConnection(
        [one, two],
        "AWS",
        connect(FIRST),
        holdsSameKey,
      ),
    ).toBe(two);
    expect(asked.map(([id]) => id)).toEqual(["c1", "c2"]);
  });

  it("asks nothing when two whole ids already decide", async () => {
    const whole = {
      id: "c1",
      label: "AWS",
      metadata: { name: "AWS", keyId: "AKIA...MPLE", accessKeyId: FIRST },
    };
    const { asked, holdsSameKey } = holder({});
    expect(
      await findConfirmedDuplicateConnection(
        [whole],
        "AWS",
        connect(FIRST),
        holdsSameKey,
      ),
    ).toBe(whole);
    expect(
      await findConfirmedDuplicateConnection(
        [whole],
        "AWS",
        connect(OTHER),
        holdsSameKey,
      ),
    ).toBeUndefined();
    expect(asked).toEqual([]);
  });

  it("leaves every other app's matching as it is, and asks nothing", async () => {
    const existing = [
      { id: "c1", label: "work", metadata: { email: "sam@acme.com" } },
      { id: "c2", label: "personal", metadata: null },
    ];
    const { asked, holdsSameKey } = holder({});
    expect(
      await findConfirmedDuplicateConnection(
        existing,
        "Personal",
        { email: "dana@acme.com" },
        holdsSameKey,
      ),
    ).toBe(existing[1]);
    expect(
      await findConfirmedDuplicateConnection(
        existing,
        null,
        undefined,
        holdsSameKey,
      ),
    ).toBe(existing[0]);
    expect(asked).toEqual([]);
  });
});

describe("the form a connection was made in", () => {
  it("reads a pasted key or account details, and nothing else", () => {
    expect(extractConnectedWith({ connectedWith: "api_key" })).toBe("api_key");
    expect(extractConnectedWith({ connectedWith: "credentials_import" })).toBe(
      "credentials_import",
    );
    // A sign-in records none, and nothing else is taken for one.
    expect(extractConnectedWith({ email: "sam@acme.com" })).toBeNull();
    expect(extractConnectedWith({ connectedWith: "oauth" })).toBeNull();
    expect(extractConnectedWith({ connectedWith: 1 })).toBeNull();
    expect(extractConnectedWith(["api_key"])).toBeNull();
    expect(extractConnectedWith(null)).toBeNull();
  });
});

describe("what a connect form starts from", () => {
  const fields = [
    { name: "accessKeyId", prefill: true },
    { name: "secretAccessKey", secret: true, prefill: true },
    { name: "region", prefill: true },
    { name: "label" },
  ];

  it("takes the marked fields' text, and never a secret field", () => {
    expect(
      connectFieldValues(fields, {
        accessKeyId: "AKIAEXAMPLE",
        secretAccessKey: "PLANTED",
        region: "eu-west-2",
        label: "prod",
        accountId: "123456789012",
      }),
    ).toEqual({ accessKeyId: "AKIAEXAMPLE", region: "eu-west-2" });
  });

  it("skips what is empty, not text, or not there", () => {
    expect(connectFieldValues(fields, { accessKeyId: "", region: 3 })).toEqual(
      {},
    );
    expect(connectFieldValues(fields, null)).toEqual({});
    expect(connectFieldValues(fields, ["eu-west-2"])).toEqual({});
  });
});
