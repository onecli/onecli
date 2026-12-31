import { describe, expect, it } from "vitest";
import {
  findSameAccount,
  formAccountLabel,
  newAccountLabel,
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
  parseLegacyDatabaseName,
  reconnectLabel,
  settleFormAccount,
  shortDatabaseServer,
  withBoundHost,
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
    expect(newAccountLabel([], another)).toBeUndefined();
    expect(newAccountLabel(existing, another)).toBe("AWS 3");
    expect(newAccountLabel(existing, another, "production")).toBeUndefined();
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

describe("the account a sign-in was made with", () => {
  const work = {
    id: "work",
    label: "sam@acme.com",
    metadata: { username: "sam@acme.com" } as unknown,
  };

  it("is the same account whatever its connection is called now", () => {
    const renamed = { ...work, label: "Work mail" };
    expect(findSameAccount([renamed], { email: "Sam@Acme.com" })).toBe(renamed);
  });

  it("is not another account a person named after it", () => {
    const misnamed = { ...work, label: "sam@home.example" };
    expect(
      findSameAccount([misnamed], { username: "sam@home.example" }),
    ).toBeUndefined();
  });

  it("goes by the label only where no account was recorded", () => {
    const old = { id: "old", label: "sam@acme.com", metadata: null };
    expect(findSameAccount([old], { email: "sam@acme.com" })).toBe(old);
  });

  it("never matches a sign-in that names no account", () => {
    expect(findSameAccount([work], undefined)).toBeUndefined();
    expect(findSameAccount([work], {})).toBeUndefined();
  });

  it("keeps one address in two workspaces, or on two hosts, apart", () => {
    const at = (workspaceId: string) => ({
      email: "sam@acme.com",
      workspaceId,
    });
    const one = { label: "sam@acme.com", metadata: at("w1") };
    expect(findSameAccount([one], at("w1"))).toBe(one);
    expect(findSameAccount([one], at("w2"))).toBeUndefined();
    const org = (organizationId: string) => ({ name: "Acme", organizationId });
    const supabase = { label: "Acme", metadata: org("o1") };
    expect(findSameAccount([supabase], org("o1"))).toBe(supabase);
    expect(findSameAccount([supabase], org("o2"))).toBeUndefined();
    const host = {
      label: "sam@acme.com",
      metadata: { email: "sam@acme.com", bound_host: "a.zendesk.com" },
    };
    const again = (host: string) =>
      withBoundHost("zendesk", { instance_host: host }, { email: work.label });
    expect(findSameAccount([host], again("a.zendesk.com"))).toBe(host);
    expect(findSameAccount([host], again("b.zendesk.com"))).toBeUndefined();
  });

  it("never replaces a connection when only one side knows the place", () => {
    const placed = { email: "sam@acme.com", workspaceId: "w1" };
    expect(findSameAccount([work], placed)).toBeUndefined();
    expect(
      findSameAccount([{ label: "sam@acme.com", metadata: placed }], {
        email: "sam@acme.com",
      }),
    ).toBeUndefined();
  });

  it("is the same sign-in only when it reaches every site it did", () => {
    const at = (...siteIds: string[]) => ({ email: "sam@acme.com", siteIds });
    const two = { label: "sam@acme.com", metadata: at("a", "b") };
    expect(findSameAccount([two], at("b", "a"))).toBe(two);
    expect(findSameAccount([two], at("a", "b", "c"))).toBe(two);
    expect(findSameAccount([two], at("a"))).toBeUndefined();
    expect(findSameAccount([two], at("c"))).toBeUndefined();
    expect(findSameAccount([work], at("a"))).toBeUndefined();
  });

  it("names the second of one address by its place", () => {
    const second = { email: "sam@acme.com", workspaceName: "Side project" };
    expect(newAccountLabel([], second)).toBeUndefined();
    expect(newAccountLabel([work], second)).toBe("sam@acme.com (Side project)");
    expect(newAccountLabel([work], { email: "SAM@acme.com" })).toBe(
      "SAM@acme.com 2",
    );
    // A person's own name says no place.
    expect(
      newAccountLabel([work], { email: "sam@acme.com", name: "Sam Lee" }),
    ).toBe("sam@acme.com 2");
    expect(
      newAccountLabel([work], {
        email: "sam@acme.com",
        bound_host: "b.host.com",
      }),
    ).toBe("sam@acme.com (b.host.com)");
  });

  it("lets a name made for one account go when another signs in", () => {
    const lab = {
      email: "sam@acme.com",
      workspaceId: "w2",
      workspaceName: "Lab",
    };
    const kim = { email: "kim@other.example", workspaceName: "Studio" };
    const made = { label: "sam@acme.com (Lab)", metadata: lab };
    expect(reconnectLabel(made, lab)).toBe("sam@acme.com (Lab)");
    expect(reconnectLabel(made, kim)).toBe("kim@other.example (Studio)");
    expect(reconnectLabel({ ...made, label: "sam@acme.com 2" }, lab)).toBe(
      "sam@acme.com 2",
    );
    // A name a person gave stays, even one that starts like the account's.
    expect(reconnectLabel({ ...made, label: "sam@acme.com old" }, kim)).toBe(
      "sam@acme.com old",
    );
  });
});

describe("formAccountLabel", () => {
  const held = [{ label: "Cloudflare" }, { label: "Work" }];
  const label = (over: {
    typed?: string;
    metadata?: Record<string, unknown>;
    another?: boolean;
  }) =>
    formAccountLabel(held, {
      typed: undefined,
      metadata: { name: "Cloudflare" },
      appName: "Cloudflare",
      another: true,
      ...over,
    });

  it("gives one more key a free name, typed or not", () => {
    expect(label({})).toBe("Cloudflare 2");
    expect(label({ metadata: undefined })).toBe("Cloudflare 2");
    expect(label({ typed: "work" })).toBe("work 2");
    expect(label({ typed: "Home" })).toBe("Home");
  });

  it("keeps the name the app gave: it is that account again", () => {
    expect(label({ metadata: { email: "sam@acme.com" } })).toBe("sam@acme.com");
  });

  it("changes nothing when no more accounts were asked for", () => {
    expect(label({ another: false })).toBe("Cloudflare");
    expect(label({ another: false, typed: "work" })).toBe("work");
    expect(label({ another: false, metadata: undefined })).toBeNull();
  });
});

describe("settleFormAccount", () => {
  const at = (workspaceId: string, workspaceName: string) => ({
    email: "sam@acme.com",
    workspaceId,
    workspaceName,
  });
  const main = { label: "sam@acme.com", metadata: at("w1", "Main") as unknown };
  const settle = (
    existing: (typeof main)[],
    over: {
      metadata?: Record<string, unknown>;
      typed?: string;
      another?: boolean;
    },
  ) =>
    settleFormAccount(existing, {
      typed: undefined,
      metadata: undefined,
      appName: "Clay",
      another: false,
      holdsSameKey: async () => false,
      ...over,
    });

  it.each([true, false])(
    "keeps a key of a second workspace beside the first (another: %s)",
    async (another) => {
      expect(
        await settle([main], { metadata: at("w2", "Lab"), another }),
      ).toEqual({ duplicate: undefined, label: "sam@acme.com (Lab)" });
    },
  );

  it.each([true, false])(
    "updates the connection of the same workspace (another: %s)",
    async (another) => {
      const again = await settle([main], {
        metadata: at("w1", "Main"),
        another,
      });
      expect(again.duplicate).toBe(main);
    },
  );

  it.each([true, false])(
    "finds the second workspace's connection by the name it was given (another: %s)",
    async (another) => {
      const lab = { label: "sam@acme.com (Lab)", metadata: at("w2", "Lab") };
      const again = { metadata: at("w2", "Renamed"), another };
      expect((await settle([main, lab], again)).duplicate).toBe(lab);
      // A third workspace, called the same as the second, got a number.
      const third = {
        label: "sam@acme.com (Lab) 2",
        metadata: at("w3", "Lab"),
      };
      const thirdAgain = { metadata: at("w3", "Lab"), another };
      expect((await settle([main, lab, third], thirdAgain)).duplicate).toBe(
        third,
      );
      // A name the person gave is theirs: a key of that account is a new one.
      const named = { ...lab, label: "Growth" };
      expect((await settle([main, named], again)).duplicate).toBeUndefined();
    },
  );

  it("keeps a typed name's connection when the key is of another workspace", async () => {
    const work = { ...main, label: "Work" };
    expect(
      await settle([work], { typed: "Work", metadata: at("w2", "Lab") }),
    ).toEqual({ duplicate: undefined, label: "Work (Lab)" });
  });

  it("goes by the name when only one side knows its workspace, unless one more was asked for", async () => {
    const old = { label: "sam@acme.com", metadata: { email: "sam@acme.com" } };
    const placed = { metadata: at("w2", "Lab") };
    expect((await settle([old], placed)).duplicate).toBe(old);
    expect(await settle([old], { ...placed, another: true })).toEqual({
      duplicate: undefined,
      label: "sam@acme.com (Lab)",
    });
    // The app did not answer, so the key names no account.
    expect((await settle([main], { typed: "sam@acme.com" })).duplicate).toBe(
      main,
    );
  });

  it("never takes a numbered key for another when neither says its place", async () => {
    const second = { label: "Clay 2", metadata: { name: "Clay" } };
    expect(await settle([second], { metadata: { name: "Clay" } })).toEqual({
      duplicate: undefined,
      label: "Clay",
    });
  });

  it("tells two AWS roles apart, whatever they are called", async () => {
    const role = (accountId: string, name: string) => ({
      username: name,
      roleArn: `arn:aws:iam::${accountId}:role/${name}`,
      accountId,
      accountName: accountId,
    });
    const work = { label: "Work 2", metadata: role("111122223333", "Deploy") };
    const fresh = async (typed: string, metadata: Record<string, unknown>) =>
      settle([work], { typed, metadata });
    // Another role of the account, under a free name and under a taken one.
    const other = role("111122223333", "Audit");
    expect(await fresh("Work", other)).toEqual({
      duplicate: undefined,
      label: "Work",
    });
    expect(await fresh("Work 2", other)).toEqual({
      duplicate: undefined,
      label: "Work 2 (111122223333)",
    });
    expect((await fresh("Work 2", work.metadata)).duplicate).toBe(work);
    // Even the same role is a new connection under a free name.
    expect((await fresh("Work", work.metadata)).duplicate).toBeUndefined();
    // One role name in two accounts.
    const agent = { label: "Agent", metadata: role("111122223333", "Agent") };
    expect(
      await settle([agent], { metadata: role("444455556666", "Agent") }),
    ).toEqual({ duplicate: undefined, label: "Agent (444455556666)" });
  });

  it("tells two Stripe accounts of one person apart", async () => {
    const stripe = (accountId: string, accountName: string) => ({
      email: "sam@acme.com",
      accountId,
      accountName,
    });
    const shop = { label: "sam@acme.com", metadata: stripe("acct_1", "Shop") };
    expect(
      await settle([shop], { metadata: stripe("acct_2", "Studio") }),
    ).toEqual({ duplicate: undefined, label: "sam@acme.com (Studio)" });
  });
});
