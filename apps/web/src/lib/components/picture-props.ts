/** The attributes a picture is drawn with: what it says, or nothing. */
export type PictureProps = Pick<
  React.ComponentProps<"span">,
  "role" | "aria-label" | "aria-hidden"
>;

/**
 * A picture with a label stands for someone its row does not name: it is
 * an image by that name, said on hover too (`PictureTip`). Without one it
 * stands beside the name it pictures, so it says nothing to a screen
 * reader.
 */
export const pictureProps = (label?: string): PictureProps =>
  label ? { role: "img", "aria-label": label } : { "aria-hidden": true };
