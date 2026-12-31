"use client";

import type { PermissionLevel } from "@/lib/api/v2-services";
import {
  LevelControl,
  type LevelControlProps,
} from "@/lib/screens/services/level-control";

export type { PermissionLevel };

export interface PermissionControlProps extends Omit<
  LevelControlProps,
  "value" | "saved" | "onValueChange"
> {
  value: PermissionLevel;
  /** Left out: a sample that shows a state and changes nothing. */
  onValueChange?: (value: PermissionLevel) => void;
}

const keep = () => {};

/**
 * The product's own three-way control (`LevelControl`), as the gallery
 * shows it: a sample may leave `onValueChange` out. Nothing is drawn here,
 * so the gallery cannot drift from what ships.
 */
export const PermissionControl = ({
  onValueChange = keep,
  ...props
}: PermissionControlProps) => (
  <LevelControl {...props} saved={props.value} onValueChange={onValueChange} />
);
