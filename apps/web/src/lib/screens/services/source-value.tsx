import { cn } from "@onecli/ui/lib/utils";
import type { ServiceSource } from "@/lib/api/v2-sources";
import { AppMark } from "@/lib/components/app-mark";
import { CUT_TEXT_FOCUS, CutTextTip } from "@/lib/components/cut-text-tip";
import { sourceIcon } from "@/lib/screens/sources/source-providers";
import {
  oldReferenceHint,
  sourceFact,
} from "@/lib/screens/sources/source-words";

/** A key's value read from a secret manager: its mark and
 *  "From 1Password: Engineering / OpenAI / credential", kept to two lines
 *  and whole in a tooltip while cut, to the pointer and the keyboard. Under
 *  it, what to do when the secret manager can no longer read it. */
export const SourceValue = ({ source }: { source: ServiceSource }) => {
  const icon = sourceIcon(source.provider);
  const fact = sourceFact(source);
  const hint = oldReferenceHint(source);
  return (
    <span className="inline-flex min-w-0 items-center gap-2">
      {icon ? <AppMark icon={icon} size={16} /> : null}
      <span className="min-w-0">
        <CutTextTip text={fact}>
          <span
            tabIndex={0}
            className={cn("line-clamp-2 wrap-anywhere", CUT_TEXT_FOCUS)}
          >
            {fact}
          </span>
        </CutTextTip>
        {hint ? <span className="text-destructive block">{hint}</span> : null}
      </span>
    </span>
  );
};
