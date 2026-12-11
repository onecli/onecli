/**
 * Loads an image into the browser's cache, so the next `<img>` of it draws
 * at once instead of a blank frame. Settles when it loads, when it fails,
 * or after `timeoutMs`: it never holds up what waits on it for long.
 */
export const preloadImage = (src: string, timeoutMs = 4_000): Promise<void> =>
  new Promise((resolve) => {
    const image = new Image();
    const settle = () => {
      clearTimeout(timer);
      image.onload = null;
      image.onerror = null;
      resolve();
    };
    const timer = setTimeout(settle, timeoutMs);
    image.onload = settle;
    image.onerror = settle;
    image.src = src;
  });
