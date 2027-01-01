import { existsSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appTargetMatches } from "../services/policy-translation/translate/app-catalog";
import { getAppPermissionDefinition } from "./app-permissions";
import { getApp } from "./registry";

const app = getApp("discord");
const method = app?.connectionMethod;
if (method?.type !== "api_key") throw new Error("expected Discord bot token");

const userEndpoint = "https://discord.com/api/v10/users/@me";
const userAgent = "DiscordBot (https://onecli.sh, 3.6.1)";
const matches = (tool: string, host: string, verb: string, path: string) =>
  appTargetMatches(
    { host, method: verb, path, hasInjections: true, isLlmHost: false },
    "discord",
    [tool],
    null,
    false,
  );

afterEach(() => vi.unstubAllGlobals());

describe("Discord bot connection", () => {
  it("registers a secret bot token and its icon", () => {
    expect(app?.connectionMethod).toMatchObject({
      type: "api_key",
      fields: [{ name: "botToken", secret: true }],
    });
    expect(
      existsSync(
        new URL(`../../../../apps/web/public${app?.icon}`, import.meta.url),
      ),
    ).toBe(true);
  });

  it("probes the bot identity with Discord authorization and User-Agent", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () =>
      Response.json({ id: "123", username: "release-bot", bot: true }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      method.resolveMetadata?.({ botToken: " bot-secret \n" }),
    ).resolves.toEqual({
      id: "123",
      name: "release-bot",
      username: "release-bot",
    });
    expect(fetchMock).toHaveBeenCalledWith(
      userEndpoint,
      expect.objectContaining({
        method: "GET",
        headers: {
          Authorization: "Bot bot-secret",
          "User-Agent": userAgent,
        },
        redirect: "error",
      }),
    );
  });

  it("rejects an invalid bot token", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async () => new Response(null, { status: 401 })),
    );
    await expect(
      method.resolveMetadata?.({ botToken: "invalid" }),
    ).rejects.toThrow("Discord rejected this bot token");
  });
});

describe("Discord permissions", () => {
  const readCases = [
    ["get_current_user", "/api/v10/users/@me"],
    ["list_guilds", "/api/v10/users/@me/guilds"],
    ["get_guild", "/api/v10/guilds/1"],
    ["list_guild_channels", "/api/v10/guilds/1/channels"],
    ["get_channel", "/api/v10/channels/2"],
    ["list_messages", "/api/v10/channels/2/messages"],
    ["get_message", "/api/v10/channels/2/messages/3"],
  ];

  it.each(readCases)(
    "matches read tool %s only on its GET route",
    (id, path) => {
      expect(matches(id, "discord.com", "GET", path)).toBe(true);
      expect(matches(id, "discord.com", "POST", path)).toBe(false);
      expect(matches(id, "discord.com.evil", "GET", path)).toBe(false);
    },
  );

  it.each([
    ["send_message", "POST", "/api/v10/channels/2/messages"],
    ["edit_message", "PATCH", "/api/v10/channels/2/messages/3"],
    [
      "add_reaction",
      "PUT",
      "/api/v10/channels/2/messages/3/reactions/thumbsup/@me",
    ],
    ["create_thread", "POST", "/api/v10/channels/2/threads"],
    ["create_thread", "POST", "/api/v10/channels/2/messages/3/threads"],
    ["delete_message", "DELETE", "/api/v10/channels/2/messages/3"],
  ])("matches write tool %s on its exact route", (id, verb, path) => {
    const definition = getAppPermissionDefinition("discord");
    const tools = definition?.groups.flatMap((group) => group.tools) ?? [];
    expect(
      tools
        .filter(({ id: toolId }) => matches(toolId, "discord.com", verb, path))
        .map(({ id: toolId }) => toolId),
    ).toEqual([id]);
  });

  it("keeps the catalog within the API and excludes admin mutations", () => {
    const tools = getAppPermissionDefinition("discord")?.groups.flatMap(
      (group) => group.tools,
    );
    expect(tools?.length).toBeGreaterThan(0);
    for (const { id } of tools ?? []) {
      expect(matches(id, "discord.com", "GET", "/settings")).toBe(false);
      expect(matches(id, "discord.com", "DELETE", "/api/v10/guilds/1")).toBe(
        false,
      );
      expect(
        matches(id, "discord.com", "PUT", "/api/v10/guilds/1/bans/2"),
      ).toBe(false);
      expect(
        matches(id, "discord.com", "PUT", "/api/v10/guilds/1/roles/2"),
      ).toBe(false);
    }
  });
});
