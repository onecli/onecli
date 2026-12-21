import type { Metadata } from "next";
import { JoinLinkPage } from "@private/sharing-server";
import { JOIN_PREVIEW } from "@/lib/link-previews";

export const metadata: Metadata = JOIN_PREVIEW;

// Invoked as a function. A build without the members piece answers not found.
export default async function Page(
  props: React.ComponentProps<typeof JoinLinkPage>,
) {
  return JoinLinkPage(props);
}
