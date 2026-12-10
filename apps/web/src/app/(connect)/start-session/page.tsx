import type { Metadata } from "next";
import { StartSessionPage } from "./_components/start-session-page";

export const metadata: Metadata = { title: "Start an agent session" };

export default function Page() {
  return <StartSessionPage />;
}
