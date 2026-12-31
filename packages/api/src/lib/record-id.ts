/**
 * How an id of ours reads: letters, digits, `-` and `_`. For an id that
 * comes from outside (an address, a tool's argument), checked before it is
 * used. It says nothing of whether the record exists or whose it is.
 */
export const RECORD_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
