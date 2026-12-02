import type { z } from "zod";
import type { countsSchema } from "@onecli/api/lib/openapi/counts";
import { v2Get } from "./v2-client";

/** `/v2/counts`: the Overview's totals of vaults, items and agents. */
export type Counts = z.infer<typeof countsSchema>;

export const read = (): Promise<Counts> => v2Get<Counts>("/counts");
