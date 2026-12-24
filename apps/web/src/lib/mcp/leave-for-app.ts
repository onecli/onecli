/**
 * The schemes of a chat app's return address: `https`, or `http` for an app
 * on the person's own computer. The API takes no other
 * (`isReturnAddress`).
 */
const LEAVES: ReadonlySet<string> = new Set(["https:", "http:"]);

/**
 * Sends the browser to a chat app's own address, with the answer to its
 * request on it: a full move, since the address is not the dashboard's.
 *
 * The address is the app's to choose, so only a web address is followed:
 * one that would run as a script on this page never is. It throws instead,
 * as it does for an address that does not read as one.
 */
export const leaveForApp = (address: string): void => {
  if (!LEAVES.has(new URL(address).protocol))
    throw new Error("Not an address to leave for.");
  window.location.assign(address);
};
