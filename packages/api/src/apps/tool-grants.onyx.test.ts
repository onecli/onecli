import { describe, expect, it } from "vitest";
import { getAppPermissionDefinition } from "./app-permissions";
import { missingPermissions } from "./missing-permissions";
import { ONYX_GRANT_CHECKED, onyxGrantOf } from "./onyx-grant";
import {
  missingPermissionTools,
  toolScopesOf,
  ungrantedTools,
} from "./tool-grants";

const ALL = (getAppPermissionDefinition("onyx")?.groups ?? []).flatMap(
  (group) => group.tools.map((tool) => tool.id),
);

/** The tools a grant hides, sorted. */
const hidden = (grant: string[]) => [...ungrantedTools("onyx", grant)].sort();

/** The grant kept for a key whose answer from Onyx is `permissions`. */
const grantOf = (...permissions: string[]) => onyxGrantOf(permissions);

/** Needs no stated permission: who the key is, agents, document sets, MCP. */
const ALWAYS = ["get_me", "list_agents", "list_document_sets", "mcp_access"];
const SEARCH = ["search", "search_history"];
const CONNECTOR_READS = ["list_connectors"];
const CONNECTORS = [
  "connector_indexing_status",
  "list_ingested_documents",
  "ingest_documents",
  "delete_ingested_document",
  "manage_connectors",
  "update_connector",
];
const BASIC_ONLY = ["list_projects", "delete_chat_session"];

const except = (...kept: string[]) =>
  ALL.filter((tool) => !kept.includes(tool)).sort();

describe("Onyx, by the permission each endpoint's reference page states", () => {
  it("has a line for every tool of the catalog, and no other", () => {
    expect(Object.keys(toolScopesOf("onyx")?.tools ?? {}).sort()).toEqual(
      [...ALL].sort(),
    );
  });

  it("writes the checked mark as the grant does", () => {
    expect(toolScopesOf("onyx")?.tools?.get_me).toEqual([ONYX_GRANT_CHECKED]);
  });

  it("hides nothing from an admin key", () => {
    expect(hidden(grantOf("admin"))).toEqual([]);
    expect(missingPermissions("onyx", grantOf("admin"))).toEqual([]);
  });

  it("hides nothing from a key that holds every permission by name", () => {
    expect(hidden(grantOf("basic", "manage:connectors", "add:agents"))).toEqual(
      [],
    );
  });

  it("concludes nothing from a grant that is not known", () => {
    expect(hidden([])).toEqual([]);
    expect(ungrantedTools("onyx", null).size).toBe(0);
    expect(ungrantedTools("onyx", undefined).size).toBe(0);
    // Permissions without the mark that Onyx was asked say nothing.
    expect(hidden(["onyx:read:search"])).toEqual([]);
    expect(missingPermissionTools("onyx", ["onyx:read:search"])).toEqual([]);
    expect(missingPermissionTools("onyx", [])).toEqual([]);
  });

  it("a key in the Basic group: no connectors, no creating agents", () => {
    expect(hidden(grantOf("basic"))).toEqual(
      [...CONNECTOR_READS, ...CONNECTORS, "create_agent"].sort(),
    );
  });

  it("with Manage Connectors too: only creating agents is out", () => {
    expect(hidden(grantOf("basic", "manage:connectors"))).toEqual([
      "create_agent",
    ]);
  });

  it("with Create Agents too: only the connectors are out", () => {
    expect(hidden(grantOf("basic", "add:agents"))).toEqual(
      [...CONNECTOR_READS, ...CONNECTORS].sort(),
    );
  });

  it("reading connectors alone lists them, and manages none", () => {
    expect(hidden(grantOf("basic", "read:connectors"))).toEqual(
      [...CONNECTORS, "create_agent"].sort(),
    );
  });

  it("a token limited to Search: the searches, and what needs nothing", () => {
    expect(hidden(grantOf("read:search"))).toEqual(
      except(...ALWAYS, ...SEARCH),
    );
  });

  it("a token limited to Chat Read: the chat lists", () => {
    expect(hidden(grantOf("read:chat"))).toEqual(
      except(...ALWAYS, "list_chat_sessions"),
    );
  });

  it("a token limited to Chat Write: chatting, and the chat lists it includes", () => {
    expect(hidden(grantOf("write:chat"))).toEqual(
      except(...ALWAYS, "list_chat_sessions", "chat"),
    );
  });

  it("keeps the tools that need basic for a key that holds it", () => {
    const out = ungrantedTools("onyx", grantOf("basic"));
    for (const tool of [...BASIC_ONLY, ...SEARCH, "chat", "update_agent"])
      expect(out.has(tool)).toBe(false);
  });

  it("never hides what Onyx states no permission for", () => {
    for (const grant of [
      [ONYX_GRANT_CHECKED],
      grantOf("read:search"),
      grantOf("basic"),
    ]) {
      const out = ungrantedTools("onyx", grant);
      for (const tool of ALWAYS) expect(out.has(tool)).toBe(false);
    }
  });

  it("names the tools each missing permission would add", () => {
    const missing = missingPermissionTools("onyx", grantOf("basic"));
    expect(missing.map((p) => [p.name, [...p.tools].sort()])).toEqual([
      ["Manage connectors", [...CONNECTOR_READS, ...CONNECTORS].sort()],
      ["Create agents", ["create_agent"]],
    ]);
  });

  it("names them for a token limited to Search", () => {
    const missing = missingPermissionTools("onyx", grantOf("read:search"));
    const byName = Object.fromEntries(
      missing.map((p) => [p.name, [...p.tools].sort()]),
    );
    expect(Object.keys(byName)).toEqual([
      "Basic access",
      "Read chats",
      "Chat",
      "Manage connectors",
      "Create agents",
    ]);
    // Basic access brings chatting and reading chats with it.
    expect(byName["Basic access"]).toEqual(
      [...BASIC_ONLY, "chat", "list_chat_sessions", "update_agent"].sort(),
    );
    expect(byName["Read chats"]).toEqual(["list_chat_sessions"]);
    // Chat includes reading chats.
    expect(byName["Chat"]).toEqual(["chat", "list_chat_sessions"]);
    expect(byName["Manage connectors"]).toEqual(
      [...CONNECTOR_READS, ...CONNECTORS].sort(),
    );
    expect(byName["Create agents"]).toEqual(["create_agent", "update_agent"]);
  });
});
