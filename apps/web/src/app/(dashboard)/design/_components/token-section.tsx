import { cn } from "@onecli/ui/lib/utils";
import { COLOR_GROUPS, RADII, TYPE_SIZES } from "./tokens-data";

/** Every colour role (drawn from the live variable, light and dark side by
 *  side, with both values written), the radius steps and the type sizes. */
export const TokenSection = () => (
  <section
    id="tokens"
    aria-labelledby="tokens-title"
    data-gallery-block="tokens"
    className="space-y-6"
  >
    <header className="space-y-1">
      <h2 id="tokens-title" className="text-xl font-semibold">
        Tokens
      </h2>
      <p className="text-muted-foreground">
        Each colour is drawn from its live variable, in light and in dark.
      </p>
    </header>

    {COLOR_GROUPS.map((group) => (
      <div key={group.title} className="space-y-2">
        <h3 className="text-sm font-medium">{group.title}</h3>
        <div className="grid grid-cols-[repeat(auto-fill,minmax(12rem,1fr))] gap-3">
          {group.tokens.map((token) => (
            <div
              key={token.name}
              className="bg-card space-y-2 rounded-lg border p-2.5"
            >
              <div className="grid grid-cols-2 gap-1.5">
                <div className="bg-background rounded-md p-1">
                  <span
                    aria-hidden
                    className="block h-8 w-full rounded-md border"
                    style={{ background: `var(--${token.name})` }}
                  />
                </div>
                <div className="dark bg-background rounded-md p-1">
                  <span
                    aria-hidden
                    className="block h-8 w-full rounded-md border"
                    style={{ background: `var(--${token.name})` }}
                  />
                </div>
              </div>
              <div className="min-w-0">
                <p className="truncate font-mono text-xs font-medium">
                  --{token.name}
                </p>
                <p className="text-muted-foreground truncate font-mono text-xs">
                  {token.light} · {token.dark}
                </p>
                <p className="text-faint-foreground text-xs">{token.use}</p>
              </div>
            </div>
          ))}
        </div>
      </div>
    ))}

    <div className="grid gap-6 lg:grid-cols-2">
      <div className="space-y-2">
        <h3 className="text-sm font-medium">
          Radius (square: every step is 0)
        </h3>
        <div className="flex flex-wrap gap-4">
          {RADII.map((radius) => (
            <div key={radius.name} className="space-y-1.5 text-center">
              <div
                className={cn(
                  "bg-brand-wash border-brand/30 size-14 border",
                  radius.className,
                )}
              />
              <p className="font-mono text-xs">{radius.name}</p>
              <p className="text-muted-foreground text-xs">{radius.value}</p>
            </div>
          ))}
        </div>
      </div>
      <div className="space-y-2">
        <h3 className="text-sm font-medium">
          Type (Tailwind sizes, body 14px)
        </h3>
        <div className="space-y-1.5">
          {TYPE_SIZES.map((size) => (
            <div key={size.name} className="flex items-baseline gap-4">
              <span className="text-muted-foreground w-28 shrink-0 font-mono text-xs">
                {size.name} {size.value}
              </span>
              <span className={cn(size.className, "truncate")}>
                Agents on Engineering may refund charges
              </span>
            </div>
          ))}
          <div className="flex items-baseline gap-4">
            <span className="text-muted-foreground w-28 shrink-0 font-mono text-xs">
              font-mono
            </span>
            <span className="truncate font-mono text-sm">
              oc_connect_7f3a9e
            </span>
          </div>
        </div>
      </div>
    </div>
  </section>
);
