import type { AppPermissionDefinition } from "./types";

const HOST = "3.basecampapi.com";

// The first segment is the account id from Launchpad's authorization
// response, so these paths stay account-scoped and destructive trash stays
// its own tool.
export const basecampPermissions: AppPermissionDefinition = {
  provider: "basecamp",
  groups: [
    {
      category: "read",
      tools: [
        {
          id: "list_projects",
          name: "List projects",
          description: "List projects in an account",
          hostPattern: HOST,
          pathPattern: "/*/projects.json",
          method: "GET",
        },
        {
          id: "get_project",
          name: "Get project",
          description: "Read one project",
          hostPattern: HOST,
          // `recordings` is a reserved collection route with the same path
          // shape as a project ID. The matcher has no numeric-segment
          // constraint, so allowing this tool also matches list_recordings.
          // Keep that permission overlap explicit until it can be excluded.
          pathPattern: "/*/projects/*.json",
          method: "GET",
        },
        {
          id: "list_todolists",
          name: "List to-do lists",
          description: "List to-do lists in a to-do set",
          hostPattern: HOST,
          pathPattern: "/*/buckets/*/todosets/*/todolists.json",
          method: "GET",
        },
        {
          id: "list_todos",
          name: "List to-dos",
          description: "List to-dos in a to-do list",
          hostPattern: HOST,
          pathPattern: "/*/buckets/*/todolists/*/todos.json",
          method: "GET",
        },
        {
          id: "get_todo",
          name: "Get to-do",
          description: "Read one to-do",
          hostPattern: HOST,
          pathPattern: "/*/buckets/*/todos/*.json",
          method: "GET",
        },
        {
          id: "list_messages",
          name: "List messages",
          description: "List messages on a message board",
          hostPattern: HOST,
          pathPattern: "/*/buckets/*/message_boards/*/messages.json",
          method: "GET",
        },
        {
          id: "list_recordings",
          name: "List recordings",
          description: "List recordings across projects",
          hostPattern: HOST,
          pathPattern: "/*/projects/recordings.json",
          method: "GET",
        },
        {
          id: "get_events",
          name: "Get events",
          description: "Read the events on a recording",
          hostPattern: HOST,
          pathPattern: "/*/buckets/*/recordings/*/events.json",
          method: "GET",
        },
      ],
    },
    {
      category: "write",
      tools: [
        {
          id: "create_todo",
          name: "Create to-do",
          description: "Add a to-do to a list",
          hostPattern: HOST,
          pathPattern: "/*/buckets/*/todolists/*/todos.json",
          method: "POST",
        },
        {
          id: "update_todo",
          name: "Update to-do",
          description: "Change a to-do",
          hostPattern: HOST,
          pathPattern: "/*/buckets/*/todos/*.json",
          method: "PUT",
        },
        {
          id: "complete_todo",
          name: "Complete to-do",
          description: "Mark a to-do complete",
          hostPattern: HOST,
          pathPattern: "/*/buckets/*/todos/*/completion.json",
          method: "POST",
        },
        {
          id: "uncomplete_todo",
          name: "Uncomplete to-do",
          description: "Clear a to-do's completion",
          hostPattern: HOST,
          pathPattern: "/*/buckets/*/todos/*/completion.json",
          method: "DELETE",
        },
        {
          id: "create_comment",
          name: "Create comment",
          description: "Comment on a recording",
          hostPattern: HOST,
          pathPattern: "/*/buckets/*/recordings/*/comments.json",
          method: "POST",
        },
        {
          id: "trash_recording",
          name: "Trash recording",
          description: "Move a recording to the trash",
          hostPattern: HOST,
          pathPattern: "/*/buckets/*/recordings/*/status/trashed.json",
          method: "PUT",
        },
      ],
    },
  ],
};
