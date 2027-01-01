import { toolFactory, type AppPermissionDefinition } from "./types";

const tool = toolFactory("discord.com");
const channels = "/api/v10/channels";
const messages = `${channels}/*/messages`;

export const discordPermissions: AppPermissionDefinition = {
  provider: "discord",
  groups: [
    {
      category: "read",
      tools: [
        tool(
          "get_current_user",
          "Get bot identity",
          "Read the connected bot's identity",
          "/api/v10/users/@me",
          ["GET"],
        ),
        tool(
          "list_guilds",
          "List guilds",
          "List guilds the bot can access",
          "/api/v10/users/@me/guilds",
          ["GET"],
        ),
        tool(
          "get_guild",
          "Get guild",
          "Read a guild's details",
          "/api/v10/guilds/*/",
          ["GET"],
        ),
        tool(
          "list_guild_channels",
          "List guild channels",
          "List channels in a guild",
          "/api/v10/guilds/*/channels",
          ["GET"],
        ),
        tool(
          "get_channel",
          "Get channel",
          "Read a channel's details",
          `${channels}/*/`,
          ["GET"],
        ),
        tool(
          "list_messages",
          "List channel messages",
          "Read messages from a channel",
          messages,
          ["GET"],
        ),
        tool(
          "get_message",
          "Get message",
          "Read a message from a channel",
          `${messages}/*/`,
          ["GET"],
        ),
      ],
    },
    {
      category: "write",
      tools: [
        tool(
          "send_message",
          "Send message",
          "Send a message to a channel",
          messages,
          ["POST"],
        ),
        tool(
          "edit_message",
          "Edit message",
          "Edit a message sent by the bot",
          `${messages}/*/`,
          ["PATCH"],
        ),
        tool(
          "add_reaction",
          "Add reaction",
          "Add a reaction to a channel message",
          `${messages}/*/reactions/*/@me`,
          ["PUT"],
        ),
        tool(
          "create_thread",
          "Create thread",
          "Create a channel thread or a thread from a message",
          `${channels}/*/threads`,
          ["POST"],
          [`${messages}/*/threads`],
        ),
        tool(
          "delete_message",
          "Delete message",
          "Delete a message from a channel; deleting others' messages requires Manage Messages",
          `${messages}/*/`,
          ["DELETE"],
        ),
      ],
    },
  ],
};
