import type { Metadata } from "next";
import { AUTHORIZE_PREVIEW } from "@/lib/link-previews";
import { AuthorizePage } from "./_components/authorize-page";

export const metadata: Metadata = AUTHORIZE_PREVIEW;

interface Props {
  params: Promise<{ requestId: string }>;
}

/**
 * `/authorize/<requestId>`: where a chat app sends its person to let it
 * use a vault. One request, explained, with Deny and Approve.
 */
export default async function Page({ params }: Props) {
  const { requestId } = await params;
  return <AuthorizePage requestId={requestId} />;
}
