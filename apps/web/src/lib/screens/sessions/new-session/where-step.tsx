"use client";

import { useId } from "react";
import Link from "next/link";
import { Box, Laptop, Plus, Terminal } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { NEW_PARAM } from "@/lib/get-started";
import { vaultPath } from "@/lib/navigation";
import { SESSION_KINDS } from "../session-words";
import { SANDBOXES } from "../sandboxes";
import { DoorButton, type DoorMark } from "./door-button";
import { HowItWorks } from "./how-it-works";
import { StepHeader, type StepHeaderProps } from "./step-header";

export type Door = "computer" | "sandboxes" | "manual";

export interface WhereStepProps extends Pick<StepHeaderProps, "titleRef"> {
  orgId: string;
  vaultId: string;
  /** False: the vault has no service a session can be given, so it says
   *  to add one first. Undefined while it is read, or when a read failed:
   *  the doors show, and each says what it could not read. */
  hasServices: boolean | undefined;
  onOpen: (door: Door) => void;
}

const COMPUTER_MARKS: readonly DoorMark[] = [
  SESSION_KINDS.claude,
  SESSION_KINDS.codex,
  SESSION_KINDS.cursor,
];

const SANDBOX_MARKS: readonly DoorMark[] = SANDBOXES.flatMap((sandbox) =>
  sandbox.icon ? [{ icon: sandbox.icon, darkIcon: sandbox.darkIcon }] : [],
).slice(0, 3);

/** The first step: what OneCLI does, then where the agent runs. */
export const WhereStep = ({
  orgId,
  vaultId,
  hasServices,
  titleRef,
  onOpen,
}: WhereStepProps) => {
  const whereId = useId();
  return (
    <>
      <StepHeader title="New agent session" titleRef={titleRef} />
      <div className="flex min-w-0 flex-col gap-5">
        <HowItWorks />
        {hasServices === false ? (
          <div className="flex flex-col items-center gap-3 border px-4 py-6 text-center">
            <p className="text-sm font-medium">Add a service first</p>
            <Button asChild>
              <Link
                href={`${vaultPath(orgId, vaultId, "services")}?${NEW_PARAM}=1`}
              >
                <Plus aria-hidden="true" />
                Add service
              </Link>
            </Button>
          </div>
        ) : (
          <section aria-labelledby={whereId} className="flex flex-col gap-2">
            <h3 id={whereId} className="text-sm font-medium">
              Where does your agent run?
            </h3>
            <div className="divide-y border">
              <DoorButton
                glyph={<Laptop />}
                title="My computer"
                line="Claude Code, Codex, Cursor"
                marks={COMPUTER_MARKS}
                onClick={() => onOpen("computer")}
              />
              <DoorButton
                glyph={<Box />}
                title="A sandbox"
                line="E2B, Daytona, Modal, Vercel, Docker"
                marks={SANDBOX_MARKS}
                onClick={() => onOpen("sandboxes")}
              />
              <DoorButton
                glyph={<Terminal />}
                title="Manual"
                line="A session token for a short job. Long-running agents use a machine."
                onClick={() => onOpen("manual")}
              />
            </div>
          </section>
        )}
      </div>
    </>
  );
};
