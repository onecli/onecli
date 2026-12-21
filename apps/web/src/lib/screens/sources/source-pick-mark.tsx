import { KeyRound } from "lucide-react";
import { AppMark } from "@/lib/components/app-mark";
import { sourceIcon } from "./source-providers";

/**
 * The mark of a source on its pick button and menu, or a key for one this
 * build draws no mark for. Unlike the list's `SourceMark` it always draws
 * something, since it is the button's only content.
 */
export const SourcePickMark = ({ provider }: { provider: string }) => {
  const icon = sourceIcon(provider);
  return icon ? <AppMark icon={icon} size={16} /> : <KeyRound />;
};
