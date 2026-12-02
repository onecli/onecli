import { z } from "zod";

/**
 * PATCH body for a connection: rename it, set whether its credential may go
 * over plain http://, or both. At least one is required.
 */
export const updateConnectionSchema = z
  .object({
    label: z.string().trim().min(1, "Label is required").max(255).optional(),
    allowPlainHttp: z.boolean().optional(),
  })
  .refine(
    (data) => data.label !== undefined || data.allowPlainHttp !== undefined,
    { message: "Label is required" },
  );

export type UpdateConnectionInput = z.infer<typeof updateConnectionSchema>;
