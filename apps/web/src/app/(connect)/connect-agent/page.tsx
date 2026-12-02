import type { Metadata } from "next";
import { ConnectAgentPage } from "./_components/connect-agent-page";

export const metadata: Metadata = { title: "Connect an agent" };

export default function Page() {
  return <ConnectAgentPage />;
}
