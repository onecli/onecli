import { LoaderCircle } from "lucide-react";

export interface PendingLabelProps {
  pending: boolean;
  /** The words while it runs, e.g. "Deleting…". */
  busy: string;
  idle: React.ReactNode;
}

/**
 * A button's label that turns into a spinner and its busy words while the
 * action runs. For buttons that cannot take `loading` themselves (an
 * `AlertDialogAction` renders its Button through `asChild`).
 */
export const PendingLabel = ({ pending, busy, idle }: PendingLabelProps) =>
  pending ? (
    <>
      <LoaderCircle aria-hidden="true" className="animate-spin" />
      {busy}
    </>
  ) : (
    idle
  );
