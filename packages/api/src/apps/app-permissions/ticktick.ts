import { toolFactory, type AppPermissionDefinition } from "./types";

const tool = toolFactory("api.ticktick.com");
const projects = "/open/v1/project";
const project = `${projects}/*`;
const tasks = "/open/v1/task";
const projectTask = `${project}/task/*`;

export const ticktickPermissions: AppPermissionDefinition = {
  provider: "ticktick",
  groups: [
    {
      category: "read",
      tools: [
        tool(
          "list_projects",
          "List projects",
          "List TickTick projects",
          projects,
          ["GET"],
        ),
        tool(
          "get_project",
          "Get project",
          "Read a project's details",
          `${project}/`,
          ["GET"],
        ),
        tool(
          "get_project_data",
          "Get project tasks",
          "Read a project and its tasks",
          `${project}/data`,
          ["GET"],
        ),
        tool(
          "get_task",
          "Get task",
          "Read a task in a project",
          `${projectTask}/`,
          ["GET"],
        ),
      ],
    },
    {
      category: "write",
      tools: [
        tool(
          "create_project",
          "Create project",
          "Add a TickTick project",
          projects,
          ["POST"],
        ),
        tool(
          "update_project",
          "Update project",
          "Change a project's settings",
          `${project}/`,
          ["POST"],
        ),
        tool("create_task", "Create task", "Add a task to TickTick", tasks, [
          "POST",
        ]),
        tool(
          "update_task",
          "Update task",
          "Change a task's details or status",
          `${tasks}/*/`,
          ["POST"],
        ),
        tool(
          "complete_task",
          "Complete task",
          "Mark a task as complete",
          `${projectTask}/complete`,
          ["POST"],
        ),
        tool(
          "delete_task",
          "Delete task",
          "Remove a task from a project",
          `${projectTask}/`,
          ["DELETE"],
        ),
        tool(
          "delete_project",
          "Delete project",
          "Delete a TickTick project",
          `${project}/`,
          ["DELETE"],
        ),
      ],
    },
  ],
};
