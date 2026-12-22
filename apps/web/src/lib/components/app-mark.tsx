import Image from "next/image";
import { iconPath } from "@/lib/api/v2-apps";

export interface AppMarkProps {
  icon: string;
  /** The icon for a dark background. null: `icon` is used on both. */
  darkIcon?: string | null;
  size?: number;
}

/**
 * An app's or a provider's mark alone, light and dark, with no tile. The
 * name always stands beside it, so the picture says nothing to a screen
 * reader. A path that is not one of the dashboard's own icons is not drawn.
 * Every mark fills the same square: one that is not square (Gmail, Google
 * Sheets) keeps its shape inside it.
 */
export const AppMark = ({ icon, darkIcon, size = 18 }: AppMarkProps) => {
  const light = iconPath(icon);
  const dark = iconPath(darkIcon) ?? light;
  const square = { width: size, height: size };
  return (
    <>
      {light ? (
        <Image
          src={light}
          alt=""
          width={size}
          height={size}
          style={square}
          className="object-contain dark:hidden"
        />
      ) : null}
      {dark ? (
        <Image
          src={dark}
          alt=""
          width={size}
          height={size}
          style={square}
          className="hidden object-contain dark:block"
        />
      ) : null}
    </>
  );
};
