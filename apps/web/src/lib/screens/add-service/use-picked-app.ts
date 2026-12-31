"use client";

import { useState } from "react";
import { toast } from "sonner";
import type { App } from "@/lib/api/v2-apps";
import { openConnectPopup } from "@/lib/connect-popup";
import { connectProblem, type ConnectStop } from "./add-service-words";
import type { ConnectDestination, ConnectedApp } from "./connect-app-step";

/** An app being connected, and the window its press opened. */
interface PickedApp {
  app: App;
  window: Window;
}

/** Says why a connect did not add the app. Nothing for a window the person
 *  closed themselves. */
const say = (stop: ConnectStop, appName: string, destination: string) => {
  const words = connectProblem(stop, appName, destination);
  if (!words) return;
  // An account that was already there was updated: not a failure.
  if (stop === "existing") toast.success(words);
  else toast.error(words);
};

/**
 * The app picked in an "Add service" dialog, for a vault or for the
 * organization. An app that was not added has no screen of its own:
 * `stopped` ends the dialog (`onEnd`) on the services it was opened from,
 * with a toast when there is something to say.
 */
export const usePickedApp = (
  { name, scope }: Pick<ConnectDestination<ConnectedApp>, "name" | "scope">,
  onEnd: () => void,
) => {
  const [picked, setPicked] = useState<PickedApp | null>(null);

  /** Call it in the press, so the browser lets the window through. One that
   *  holds it back leaves the apps where they are, to press again. */
  const pick = (app: App) => {
    const opened = openConnectPopup(app.id, scope);
    if (opened) setPicked({ app, window: opened });
    else say("blocked", app.name, name);
  };

  const stopped = (stop: ConnectStop) => {
    if (picked) say(stop, picked.app.name, name);
    onEnd();
  };

  return { picked, pick, stopped };
};
