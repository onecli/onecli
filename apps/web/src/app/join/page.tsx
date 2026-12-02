import type { Metadata } from "next";
import { JoinLinkPage } from "@private/sharing-server";

export const metadata: Metadata = { title: "Join an organization" };

// Invoked as a function. A build without the members piece answers not found.
export default async function Page(
  props: React.ComponentProps<typeof JoinLinkPage>,
) {
  return JoinLinkPage(props);
}
