import { SquareTerminal } from "lucide-react";

/** The signed-in line's mark: a terminal, whichever agent ran `onecli
 *  login`, on the brand wash an unknown agent's tile uses. The words beside
 *  it say who, so it says nothing to a screen reader. */
export const YourAgentTile = () => (
  <span
    aria-hidden="true"
    className="bg-brand-wash text-brand-ink flex size-8 shrink-0 items-center justify-center"
  >
    <SquareTerminal className="size-3/5" />
  </span>
);
