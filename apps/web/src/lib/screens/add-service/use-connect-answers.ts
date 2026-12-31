"use client";

import { useState } from "react";
import { useAppMessages } from "@/hooks/use-app-connected";

/**
 * Every answer of the connect window an add dialog opened, for as long as
 * its page is up: `signedIn` reads the services again. The window may have
 * added permissions to an account that was already here, or answer after the
 * dialog closed: a partial sign-in leaves it open to sign in once more.
 *
 * Nothing is heard until the dialog was open once. A window that something
 * else on the page opened (Reconnect) is that one's to read.
 */
export const useConnectAnswers = (open: boolean, signedIn: () => void) => {
  const [opened, setOpened] = useState(open);
  if (open && !opened) setOpened(true);
  useAppMessages({
    onConnected: () => {
      if (opened) signedIn();
    },
  });
};
