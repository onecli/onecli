"use client";

import { FolderLock, KeyRound, type LucideIcon } from "lucide-react";
import type { SourceEntry } from "@/lib/api/v2-sources";
import { BrowsePickerDialog, type BrowseLevel } from "./browse-picker-dialog";
import type { SourcePickerProps } from "./source-picker-props";

const LEVELS = [
  {
    noun: "projects",
    part: "project",
    empty: "No projects. Give the machine account access to one.",
  },
  { noun: "secrets", part: "secret", empty: "This project has no secrets." },
] as const satisfies readonly BrowseLevel[];

const iconOf = (entry: SourceEntry): LucideIcon =>
  entry.kind === "folder" ? FolderLock : KeyRound;

/**
 * Picks a Bitwarden Secrets Manager secret by drilling project, secret.
 * The key stores `bw://<secret id>`, so the path names the steps and not
 * the reference.
 */
export const BitwardenPickerDialog = (props: SourcePickerProps) => (
  <BrowsePickerDialog
    {...props}
    provider="bitwarden"
    title="Use a Bitwarden secret"
    description="Pick a project and a secret."
    levels={LEVELS}
    iconOf={iconOf}
  />
);
