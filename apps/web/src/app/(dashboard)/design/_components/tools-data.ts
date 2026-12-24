import type { PermissionLevel } from "@/lib/api/v2-services";

export interface ToolGroup {
  title: string;
  tools: { name: string; description: string; level: PermissionLevel }[];
}

/** Sample tools for the gallery, grouped as the drawer groups them today.
 *  Not in a client file: the gallery's server components read them too. */
export const SAMPLE_GROUPS: ToolGroup[] = [
  {
    title: "Read-only",
    tools: [
      {
        name: "list_charges",
        description: "List charges and their status",
        level: "allow",
      },
      {
        name: "get_customer",
        description: "Read one customer",
        level: "allow",
      },
    ],
  },
  {
    title: "Write / delete",
    tools: [
      {
        name: "create_refund",
        description: "Refund all or part of a charge",
        level: "ask",
      },
      {
        name: "delete_customer",
        description: "Delete a customer for good",
        level: "never",
      },
    ],
  },
];
