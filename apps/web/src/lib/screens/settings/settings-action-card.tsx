"use client";

import { useId } from "react";
import type { LucideIcon } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { cn } from "@onecli/ui/lib/utils";

export interface SettingsActionCardProps {
  title: string;
  description: React.ReactNode;
  /** The card's one button. It usually opens a dialog, given as children. */
  action: {
    label: string;
    onClick: () => void;
    icon?: LucideIcon;
    disabled?: boolean;
  };
  /** The action cannot be undone: a red border and a red button. */
  danger?: boolean;
  children?: React.ReactNode;
}

/**
 * A Settings card that does one thing: its title and line on the left, its
 * button on the right. On a phone the button goes under the line, the full
 * width, and a finger gets 44px of it.
 */
export const SettingsActionCard = ({
  title,
  description,
  action,
  danger = false,
  children,
}: SettingsActionCardProps) => {
  const titleId = useId();
  const Icon = action.icon;
  return (
    <section
      aria-labelledby={titleId}
      className={cn(
        "bg-card flex flex-col gap-4 rounded-lg border p-5 sm:flex-row sm:items-center sm:justify-between",
        danger && "border-destructive/40",
      )}
    >
      <div className="flex min-w-0 flex-col gap-1">
        <h2 id={titleId} className="text-sm font-medium">
          {title}
        </h2>
        <p className="text-muted-foreground text-sm wrap-anywhere">
          {description}
        </p>
      </div>
      <Button
        variant={danger ? "destructive" : "outline"}
        className="w-full sm:w-auto pointer-coarse:h-11"
        disabled={action.disabled}
        onClick={action.onClick}
      >
        {Icon ? <Icon aria-hidden="true" /> : null}
        {action.label}
      </Button>
      {children}
    </section>
  );
};
