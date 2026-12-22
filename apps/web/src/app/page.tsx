import type { Metadata } from "next";
import { SITE_TITLE } from "@/lib/site-metadata";
import { HomeRedirect } from "./_components/home-redirect";

// The plain address, pasted into a chat: the card names the product.
export const metadata: Metadata = { title: { absolute: SITE_TITLE } };

export default function Home() {
  return <HomeRedirect />;
}
