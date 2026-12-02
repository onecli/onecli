/** Extra origins required by the installed sign-in and payment providers. */
export interface PolicyOrigins {
  script: readonly string[];
  connect: readonly string[];
  frame: readonly string[];
}
