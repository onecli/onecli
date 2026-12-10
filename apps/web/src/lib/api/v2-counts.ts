import type { z } from "zod";
import type { countsSchema } from "@onecli/api/lib/openapi/counts";
import { v2Get } from "./v2-client";

/** Totals over the vaults the person can use in this organization. */
export type Counts = z.infer<typeof countsSchema>;

/** `GET /v2/counts`. */
export const counts = (): Promise<Counts> => v2Get<Counts>("/counts");
