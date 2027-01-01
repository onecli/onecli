import { asRecord } from "../lib/connection-display";
import type { AppDefinition } from "./types";

const USER_ENDPOINT = "https://discord.com/api/v10/users/@me";
const USER_AGENT = "DiscordBot (https://onecli.sh, 3.6.1)";

export const discord: AppDefinition = {
  id: "discord",
  name: "Discord",
  apiDocsUrl:
    "https://discord.com/developers/docs/resources/user#get-current-user",
  icon: "/icons/discord.svg",
  description: "Read and send messages in Discord servers.",
  connectionMethod: {
    type: "api_key",
    fields: [
      {
        name: "botToken",
        label: "Bot token",
        description: "A bot token from your Discord Developer Portal app.",
        placeholder: "Enter Discord bot token",
        secret: true,
      },
    ],
    resolveMetadata: async ({ botToken }) => {
      const response = await fetch(USER_ENDPOINT, {
        method: "GET",
        headers: {
          Authorization: `Bot ${botToken?.trim() ?? ""}`,
          "User-Agent": USER_AGENT,
        },
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
      if (response.status === 401) {
        throw new Error(
          "Discord rejected this bot token. Double-check the token or create a new one in the Developer Portal.",
        );
      }
      if (!response.ok) {
        throw new Error(`Discord bot verification failed: ${response.status}`);
      }

      const bot = asRecord(await response.json().catch(() => null));
      if (
        !bot ||
        typeof bot.id !== "string" ||
        typeof bot.username !== "string"
      ) {
        throw new Error("Discord returned an invalid bot profile");
      }
      return { id: bot.id, name: bot.username, username: bot.username };
    },
  },
  labelHint: 'e.g. "release-bot", "incident-notifications"',
};
