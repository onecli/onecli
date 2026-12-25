import { installEnvProxy } from "@onecli/api/lib/env-proxy";
import { serveApiServer } from "./serve";

// Server-side fetch honours HTTP(S)_PROXY and NO_PROXY (#677).
installEnvProxy();
serveApiServer();
