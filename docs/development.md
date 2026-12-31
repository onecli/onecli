# Developing OneCLI

## Prerequisites

- **[mise](https://mise.jdx.dev)** (installs Node.js, pnpm, and other tools)
- **Rust** (for the gateway)
- **Docker** (for PostgreSQL)

## Setup

```bash
mise install
pnpm install
pnpm dev
```

That's the whole setup. `pnpm dev` creates `.env` if you don't have one,
generates every required secret into it (never touching a value you set),
starts PostgreSQL, applies migrations, generates the Prisma client, and runs
web, api and gateway as host processes. Dashboard at
**http://localhost:10254**, gateway at **http://localhost:10255**.

### Opening it at another address

To open the dashboard through a tunnel (ngrok, Cloudflare Tunnel) or from a
phone on your network, start it with the address you will open:

```bash
ONECLI_EXTERNAL_URL=https://your-tunnel.example.com pnpm dev
ONECLI_EXTERNAL_URL=http://192.168.1.50:10254 pnpm dev
```

Port 10254 is the only one to expose: it passes API and gateway calls on. At an
address you did not name, the page is drawn but nothing on it works.

## Commands

| Command                            | Description                                                     |
| ---------------------------------- | --------------------------------------------------------------- |
| `pnpm dev`                         | The whole stack from one command (creates + tops up `.env`)     |
| `pnpm dev -- --filter=@onecli/web` | Just one service (any turbo filter works)                       |
| `pnpm run setup`                   | Self-host install wizard (Docker Compose)                       |
| `pnpm build`                       | Production build                                                |
| `pnpm check`                       | Lint + types + format + script tests (the pre-push gate and CI) |
| `pnpm test`                        | Run the test suites                                             |
| `pnpm db:up`                       | Start PostgreSQL (Docker) — `pnpm dev` does this for you        |
| `pnpm db:down`                     | Stop PostgreSQL                                                 |
| `pnpm db:generate`                 | Generate Prisma client                                          |
| `pnpm db:migrate`                  | Run database migrations                                         |
| `pnpm db:studio`                   | Open Prisma Studio                                              |

## Project structure

```
apps/
  web/                # Next.js dashboard (port 10254)
  api-server/         # Hono API server (/v1, port 10256)
  gateway/            # Rust gateway (credential injection, port 10255)
  gateway-e2e/        # Gateway end-to-end suite
packages/
  api/                # Shared API package (routes + services)
  db/                 # Prisma ORM + migrations
  ui/                 # Shared UI components (shadcn/ui)
scripts/
  dev.mjs             # The `pnpm dev` launcher
  setup/              # The `pnpm run setup` wizard
  install.sh          # The curl | sh installer
docker/
  web.Dockerfile              # Dashboard image
  api.Dockerfile              # API image
  migrations.Dockerfile       # One-shot migration runner (prisma CLI + migrations)
  gateway.Dockerfile          # Gateway image
  docker-compose.yml          # The self-host stack
  docker-compose.build.yml    # Build-from-source overlay
  docker-compose.dev.yml      # Dev postgres only (`pnpm db:up`)
```

## Configuration

See [self-hosting.md](self-hosting.md#configuration) for the environment
variable reference. Every required value is generated for you.
