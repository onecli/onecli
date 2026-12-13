import Link from "next/link";
import { ownAppWords, type OwnAppLink } from "./own-app-links";

export interface OwnAppLineProps {
  link: OwnAppLink;
}

/**
 * One line under a picked app, for a person who may change it: whose OAuth
 * app its sign-ins use, and a link to the page where that is set.
 */
export const OwnAppLine = ({ link }: OwnAppLineProps) => {
  const words = ownAppWords(link.client);
  if (!words) return null;
  return (
    <p className="text-muted-foreground text-xs">
      {words.sentence}{" "}
      <Link
        href={link.href}
        className="text-foreground focus-visible:ring-ring rounded-sm underline underline-offset-2 outline-none focus-visible:ring-2"
      >
        {words.link}
      </Link>
    </p>
  );
};
