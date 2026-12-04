import { AppMark } from "@/lib/components/app-mark";
import type { ProviderWords } from "./activity-words";

/** The app or provider a request went to: its mark, when it has one, and
 *  its name, cut short where the room ends. */
export const ProviderName = ({ provider }: { provider: ProviderWords }) => (
  <span className="flex min-w-0 items-center gap-1.5" title={provider.name}>
    {provider.icon ? (
      <span aria-hidden="true" className="flex shrink-0">
        <AppMark icon={provider.icon} darkIcon={provider.darkIcon} size={14} />
      </span>
    ) : null}
    <span className="truncate text-sm">{provider.name}</span>
  </span>
);
