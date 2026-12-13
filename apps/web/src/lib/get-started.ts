import {
  ACCOUNT_PATH,
  accessPath,
  onboardingPath,
  vaultPath,
} from "@/lib/navigation";

/**
 * The Get started card: the three things a vault needs before an agent
 * can work, in the order the sidebar's card lists them.
 */
export const SETUP_STEPS = ["agent", "service", "session"] as const;
export type SetupStep = (typeof SETUP_STEPS)[number];

/**
 * What an agent reaches the vault with: a device of the person's (the
 * terminal `onecli login` signed in), else a machine of the vault, else
 * nothing yet.
 */
export type AgentLink = "device" | "machine" | null;

/** Where each step stands, as the API answered. */
export interface SetupState {
  agent: AgentLink;
  service: boolean;
  session: boolean;
}

export const isStepDone = (state: SetupState, step: SetupStep): boolean =>
  step === "agent" ? state.agent !== null : state[step];

/** `?new=1` on a vault's list page: the page opens its own "new" dialog,
 *  as its button does, and takes the mark off the address. */
export const NEW_PARAM = "new";

export const SETUP_STEP_WORDS: Record<
  SetupStep,
  { title: string; help: string }
> = {
  agent: {
    title: "Connect your agent",
    help: "Give it a prompt, then approve its sign-in.",
  },
  service: {
    title: "Add a service",
    help: "An app or key your agent can use.",
  },
  session: {
    title: "Start an agent session",
    help: "Gives your agent chosen services for a set time.",
  },
};

/**
 * Where a step's link goes. A step to do opens where it is done (the
 * first-run prompt, or a list page with its "new" dialog open). A step
 * that is done opens where what it made is listed.
 */
export const setupStepHref = (
  orgId: string,
  vaultId: string,
  step: SetupStep,
  state: SetupState,
): string => {
  switch (step) {
    case "agent":
      if (state.agent === "device") return ACCOUNT_PATH;
      if (state.agent === "machine")
        return accessPath(orgId, vaultId, "machines");
      return onboardingPath(orgId, vaultId);
    case "service":
    case "session": {
      const list = vaultPath(
        orgId,
        vaultId,
        step === "service" ? "services" : "sessions",
      );
      return state[step] ? list : `${list}?${NEW_PARAM}=1`;
    }
  }
};

/** Where this browser remembers that the person closed the card. */
export const getStartedClosedKey = (orgId: string): string =>
  `onecli:get-started-closed:${orgId}`;

/** "1 of 3". */
export const setupCount = (done: number): string =>
  `${done} of ${SETUP_STEPS.length}`;
