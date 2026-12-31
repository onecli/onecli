"use client";

import { CircleAlert, RotateCw } from "lucide-react";
import {
  Alert,
  AlertDescription,
  AlertTitle,
} from "@onecli/ui/components/alert";
import { Button } from "@onecli/ui/components/button";

export interface ScreenErrorProps {
  /** What could not be loaded, as a sentence: "Could not load this page". */
  title: string;
  /** What helps, when trying again alone does not. */
  help?: string;
  /** The call's request id, to quote when asking for help. */
  requestId?: string | null;
  onRetry: () => void;
  retrying?: boolean;
}

/** A failed read, with retry in place. */
export const ScreenError = ({
  title,
  help = "Nothing changed. Try again.",
  requestId,
  onRetry,
  retrying = false,
}: ScreenErrorProps) => (
  <Alert variant="destructive" aria-live="polite">
    <CircleAlert aria-hidden="true" />
    <AlertTitle>{title}</AlertTitle>
    <AlertDescription>
      <p>{help}</p>
      {requestId ? (
        <p className="text-xs">
          Request id: <span className="font-mono">{requestId}</span>
        </p>
      ) : null}
      <Button
        variant="outline"
        size="sm"
        className="mt-2"
        onClick={onRetry}
        disabled={retrying}
      >
        <RotateCw
          aria-hidden="true"
          className={retrying ? "animate-spin" : undefined}
        />
        {retrying ? "Trying…" : "Try again"}
      </Button>
    </AlertDescription>
  </Alert>
);
