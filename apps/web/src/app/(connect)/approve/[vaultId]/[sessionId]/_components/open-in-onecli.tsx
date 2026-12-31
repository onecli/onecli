import Link from "next/link";
import { Button } from "@onecli/ui/components/button";
import { OPEN_IN_ONECLI } from "./approve-words";

export interface OpenInOnecliProps {
  /** A page of the dashboard, built from ids the API answered. */
  href: string;
}

/** The one way from this page into the dashboard. */
export const OpenInOnecli = ({ href }: OpenInOnecliProps) => (
  <Button asChild variant="outline" className="mt-1 max-sm:h-11">
    <Link href={href}>{OPEN_IN_ONECLI}</Link>
  </Button>
);
