"use client";

import { useMe } from "@/hooks/use-me";
import { firstName } from "@/lib/user-display";
import { YourAgentRowLayout } from "./your-agent-row-layout";

export interface YourAgentRowProps {
  /** On the right: Connect an agent, or the day it signed in. */
  aside: React.ReactNode;
}

/**
 * The person's sign-in: a terminal tile, "<first name> is connected", and
 * what their agent can do. Only the person's own `onecli login` key in this
 * organization draws it (`useYourAgent`), so the name is always the
 * signed-in person's. It waits for that name rather than showing a
 * stand-in first and then changing. With no name to read: "You are
 * connected".
 */
export const YourAgentRow = ({ aside }: YourAgentRowProps) => {
  const me = useMe();
  const first = firstName(me.data?.user.name, me.data?.user.email);
  return (
    <YourAgentRowLayout
      name={
        me.isPending
          ? null
          : first
            ? `${first} is connected`
            : "You are connected"
      }
      aside={aside}
    />
  );
};
