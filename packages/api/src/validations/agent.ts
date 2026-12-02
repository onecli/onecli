import { z } from "zod";

/** An agent's identifier: the install script's `agent=` takes one. */
export const IDENTIFIER_REGEX = /^[a-z0-9][a-z0-9-]{0,49}$/;

/** A short lowercase label: an agent's provider or kind (claude, boat). It
 *  never decides access. The CLI's `checkLabel` holds the same rule. */
export const AGENT_LABEL_REGEX = /^[a-z0-9][a-z0-9._-]{0,31}$/;

export const updateAgentSchema = z.object({
  name: z.string().trim().min(1).max(255),
});
