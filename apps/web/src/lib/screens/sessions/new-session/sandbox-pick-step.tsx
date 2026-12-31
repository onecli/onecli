"use client";

import { Box } from "lucide-react";
import { AppMark } from "@/lib/components/app-mark";
import { SANDBOXES, type Sandbox } from "../sandboxes";
import { StepHeader, type StepHeaderProps } from "./step-header";

export interface SandboxPickStepProps extends Pick<
  StepHeaderProps,
  "onBack" | "titleRef"
> {
  onPick: (sandbox: Sandbox) => void;
}

/** A sandbox: which one, as a tile each. */
export const SandboxPickStep = ({
  onBack,
  titleRef,
  onPick,
}: SandboxPickStepProps) => (
  <>
    <StepHeader title="In a sandbox" onBack={onBack} titleRef={titleRef} />
    <ul className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
      {SANDBOXES.map((sandbox) => (
        <li key={sandbox.id}>
          <button
            type="button"
            onClick={() => onPick(sandbox)}
            className="bg-card hover:bg-accent/60 hover:border-input focus-visible:ring-ring/30 flex h-16 w-full items-center gap-3 border px-3.5 text-left text-sm font-semibold transition-colors outline-none focus-visible:ring-[3px]"
          >
            {sandbox.icon ? (
              <AppMark
                icon={sandbox.icon}
                darkIcon={sandbox.darkIcon}
                size={24}
              />
            ) : (
              <span
                aria-hidden="true"
                className="bg-muted flex size-6 items-center justify-center"
              >
                <Box className="size-4" />
              </span>
            )}
            {sandbox.label}
          </button>
        </li>
      ))}
    </ul>
  </>
);
