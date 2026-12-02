import type { Metadata } from "next";
import { PlanScreen, planTitle } from "@private/plans-server";

export const generateMetadata = (): Metadata => ({ title: planTitle() });

/**
 * The organization's plan page: the build's own screen, or in a build that
 * has none, the card that points at the hosted product. The browser tab
 * says what the page's header says.
 */
export default function PlanPage() {
  return <PlanScreen />;
}
