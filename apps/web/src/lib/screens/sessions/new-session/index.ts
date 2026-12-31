/**
 * "New agent session": a dialog that asks where the agent runs, then
 * gives the one thing that place needs (a command, a prompt, an auth key
 * or a session token), and follows the new session to its first call.
 * The hooks read `session-watch` straight, a module with no React.
 */
export { NewSessionDialog } from "./new-session-dialog";
