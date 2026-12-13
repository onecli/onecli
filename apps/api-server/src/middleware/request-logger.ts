import pino from "pino";
import { createRequestLogger } from "@onecli/api/lib/request-log";

const requestLog = pino({
  level: "info",
  ...(process.env.NODE_ENV === "production"
    ? {}
    : { transport: { target: "pino-pretty" } }),
});

// One pino line per request; the fields and rules live in
// `@onecli/api/lib/request-log` (and its tests). Slow requests log at `warn`.
export const requestLogger = createRequestLogger((line, slow) => {
  requestLog[slow ? "warn" : "info"](line, "request");
});
