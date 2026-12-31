"use client";

import { useEffect, useRef } from "react";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { ArrowDown, ArrowUp, GripVertical } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { cn } from "@onecli/ui/lib/utils";
import type { LlmKeyOrderService } from "@/lib/api/v2-llm-key-order";
import { keyNotes } from "./llm-key-order-words";

export interface LlmKeyOrderRowProps {
  service: LlmKeyOrderService;
  place: number;
  count: number;
  /** While a save or a reset is on its way: the key does not move. */
  disabled?: boolean;
  onMove: (from: number, to: number) => void;
}

/**
 * One key in the Edit order dialog: a handle to drag it (or to pick it up
 * with Space and move it with the arrow keys), and buttons to move it one
 * place up or down. A button keeps the focus as its key moves, and hands
 * it to the other one when its key reaches the end of the list.
 */
export const LlmKeyOrderRow = ({
  service,
  place,
  count,
  disabled = false,
  onMove,
}: LlmKeyOrderRowProps) => {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: service.id, disabled });
  const up = useRef<HTMLButtonElement>(null);
  const down = useRef<HTMLButtonElement>(null);
  const pressed = useRef<"up" | "down" | null>(null);

  useEffect(() => {
    const was = pressed.current;
    if (was === null) return;
    pressed.current = null;
    const [same, other] =
      was === "up" ? [up.current, down.current] : [down.current, up.current];
    (same?.disabled ? other : same)?.focus();
  }, [place]);

  const step = (to: "up" | "down") => {
    pressed.current = to;
    onMove(place, to === "up" ? place - 1 : place + 1);
  };

  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className={cn(
        "bg-card flex items-center gap-2 border px-2 py-2",
        isDragging && "relative z-10 shadow-md",
      )}
    >
      <button
        type="button"
        ref={setActivatorNodeRef}
        className="text-muted-foreground hover:text-foreground focus-visible:ring-ring flex size-8 shrink-0 cursor-grab pointer-coarse:size-11 touch-none items-center justify-center focus-visible:ring-2 focus-visible:outline-none"
        aria-label={`Move ${service.name}`}
        {...attributes}
        {...listeners}
      >
        <GripVertical className="size-4" aria-hidden="true" />
      </button>
      <span className="text-muted-foreground w-7 shrink-0 text-right text-sm tabular-nums">
        {place + 1}.
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium wrap-anywhere">
          {service.name}
        </span>
        <span className="text-muted-foreground block text-xs">
          {keyNotes(service).join(" · ")}
        </span>
      </span>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="pointer-coarse:size-11"
        ref={up}
        aria-label={`Move ${service.name} up`}
        disabled={disabled || place === 0}
        onClick={() => step("up")}
      >
        <ArrowUp aria-hidden="true" />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="pointer-coarse:size-11"
        ref={down}
        aria-label={`Move ${service.name} down`}
        disabled={disabled || place === count - 1}
        onClick={() => step("down")}
      >
        <ArrowDown aria-hidden="true" />
      </Button>
    </li>
  );
};
