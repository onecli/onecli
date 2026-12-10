"use client";

import { useState } from "react";
import { ArrowRightLeft } from "lucide-react";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@onecli/ui/components/alert-dialog";
import { Button } from "@onecli/ui/components/button";
import { MoveFields } from "./move-fields";

/**
 * The move confirm as a real AlertDialog (question 11): a click outside
 * does not close it, only Cancel or Escape. Opened from the service's Move.
 */
export const MoveDialog = ({
  service,
  from,
}: {
  service: string;
  from: string;
}) => {
  const [open, setOpen] = useState(false);
  return (
    <AlertDialog open={open} onOpenChange={setOpen}>
      <AlertDialogTrigger asChild>
        <Button variant="outline">
          <ArrowRightLeft />
          Move
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Move &ldquo;{service}&rdquo;?</AlertDialogTitle>
          <AlertDialogDescription>
            Agent sessions on the vault it leaves lose it. Agent sessions on the
            new vault can use it from their next request.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <MoveFields from={from} onCancel={() => setOpen(false)} />
      </AlertDialogContent>
    </AlertDialog>
  );
};
