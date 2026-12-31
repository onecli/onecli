import { cn } from "@onecli/ui/lib/utils";
import { pictureProps } from "@/lib/components/picture-props";
import { PictureTip } from "@/lib/components/picture-tip";
import { MACHINE_IMAGE_SIZE, machineImage } from "./machine-image";

export interface MachineTileProps {
  /** The machine's id: its image is made from it (`machineImage`), so the
   *  machine keeps the same one for good. */
  id: string;
  /** What the tile says, to a screen reader and on hover, where the row
   *  does not name the machine. Unset: beside its name, it says nothing. */
  label?: string;
  /** Its size. Unset: the size of a list row's tile. */
  className?: string;
}

/**
 * A machine's square: its own image, so machines, and the agent sessions
 * they start, tell apart at a glance. Square, as every corner is.
 */
export const MachineTile = ({ id, label, className }: MachineTileProps) => {
  const image = machineImage(id);
  return (
    <PictureTip label={label}>
      <span
        {...pictureProps(label)}
        className={cn(
          "flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-none",
          className,
        )}
      >
        <svg
          viewBox={`0 0 ${MACHINE_IMAGE_SIZE} ${MACHINE_IMAGE_SIZE}`}
          shapeRendering="crispEdges"
          className="size-full"
        >
          <rect
            width={MACHINE_IMAGE_SIZE}
            height={MACHINE_IMAGE_SIZE}
            fill={image.background}
          />
          {image.rects.map((rect) => (
            <rect
              key={`${rect.x}-${rect.y}`}
              {...rect}
              fill={image.foreground}
            />
          ))}
        </svg>
      </span>
    </PictureTip>
  );
};
