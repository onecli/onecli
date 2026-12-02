import { Ban, Check, Hand, KeyRound } from "lucide-react";
import { Badge } from "@onecli/ui/components/badge";
import { GalleryBlock } from "./gallery-block";
import { StateCell } from "./state-cell";

export const BadgeBlock = () => (
  <GalleryBlock
    name="Badge"
    summary="Existing variants, plus allow, ask, never and key. A word always rides with the colour."
  >
    <StateCell state="permission">
      <Badge variant="allow">
        <Check />
        Always allowed
      </Badge>
      <Badge variant="ask">
        <Hand />
        Needs approval
      </Badge>
      <Badge variant="never">
        <Ban />
        Never
      </Badge>
    </StateCell>
    <StateCell state="item type">
      <Badge variant="key">
        <KeyRound />
        API key
      </Badge>
      <Badge variant="outline" className="font-mono">
        api.github.com
      </Badge>
    </StateCell>
    <StateCell state="existing">
      <Badge>Default</Badge>
      <Badge variant="secondary">Shared</Badge>
      <Badge variant="outline">Waiting</Badge>
      <Badge variant="destructive">Blocked</Badge>
    </StateCell>
    <StateCell state="permission summary (4.2)" wide>
      <div className="flex flex-col gap-1.5 text-sm">
        <span className="flex items-center gap-2">
          <Badge variant="allow">
            <Check />
            Reads allowed
          </Badge>
          <Badge variant="ask">
            <Hand />
            writes ask
          </Badge>
        </span>
        <span className="text-muted-foreground flex items-center gap-2">
          <Badge variant="outline">Off for agents</Badge>
          <span>Custom: 12 allowed, 3 ask, 2 never</span>
        </span>
      </div>
    </StateCell>
  </GalleryBlock>
);
