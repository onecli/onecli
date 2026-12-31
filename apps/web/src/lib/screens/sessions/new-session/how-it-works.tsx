import { Bot, KeyRound } from "lucide-react";
import { AppMark } from "@/lib/components/app-mark";
import { BrandMark } from "@/lib/components/brand-mark";
import { PictureNode } from "./picture-node";
import { PictureWire } from "./picture-wire";

/**
 * What OneCLI does, as one picture: the agent's call leaves with no
 * credential, and OneCLI adds it on the way to the app. The picture says
 * nothing to a screen reader: the line under it says it all. From `sm` up
 * the wires' words say it on screen, so the line is only heard. On a phone
 * those words hide, and the line shows.
 */
export const HowItWorks = () => (
  <figure className="bg-muted/60 flex flex-col gap-3 px-4 pt-4 pb-3 sm:pb-7">
    <div
      aria-hidden="true"
      className="grid grid-cols-[auto_1fr_auto_1fr_auto] items-start gap-2.5"
    >
      <PictureNode label="Your agent">
        <Bot className="size-5" />
      </PictureNode>
      <PictureWire
        label="no credentials"
        run="wire-in"
        dotClassName="bg-input"
      />
      <PictureNode label="OneCLI" className="border-brand">
        <BrandMark className="text-brand-ink h-3.5 w-5" />
        <span className="bg-brand text-brand-foreground absolute -top-2 -right-2 flex size-4 items-center justify-center">
          <KeyRound className="size-2.5" />
        </span>
      </PictureNode>
      <PictureWire
        label="credentials added"
        run="wire-out"
        dotClassName="bg-brand"
      />
      <PictureNode label="Your apps">
        <AppMark
          icon="/icons/github.svg"
          darkIcon="/icons/github-light.svg"
          size={18}
        />
        <AppMark icon="/icons/stripe.svg" size={18} />
      </PictureNode>
    </div>
    <figcaption className="text-center text-[13px] sm:sr-only">
      OneCLI adds your credentials on the way out. Your agent never sees them.
    </figcaption>
  </figure>
);
