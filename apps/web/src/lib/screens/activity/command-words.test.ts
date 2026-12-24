import { describe, expect, it } from "vitest";
import {
  APPROVE_THE_COMMAND,
  approveCommandWords,
  canFinishThisRun,
  canRunItOnce,
  COMMAND_APPROVED,
  COMMAND_LABEL,
  COULD_NOT_KEEP,
} from "./command-words";

describe("the words of a request that came from a command", () => {
  it("are the fixed ones", () => {
    expect(COMMAND_LABEL).toBe("Command, as the agent gave it");
    expect(APPROVE_THE_COMMAND).toBe("Approve the command");
    expect(COMMAND_APPROVED).toBe("Command approved");
    expect(COULD_NOT_KEEP).toBe(
      "OneCLI could not keep this request, so it cannot send it for the agent. Approve the command, and the agent runs it again.",
    );
    expect(canRunItOnce("scout")).toBe(
      "scout can run it once. Nothing was sent yet.",
    );
    expect(canFinishThisRun("scout")).toBe(
      "scout can finish this run of it. This request goes out now.",
    );
  });

  it("a request that only reads says its reads go through", () => {
    expect(approveCommandWords({ commandReadsOnly: true })).toBe(
      "Approve the command lets this agent run it once: its reads that use the same service as this request go through without asking, for 15 minutes at most. OneCLI cannot check what the command does.",
    );
  });

  it("any other request says its calls go through", () => {
    expect(approveCommandWords({ commandReadsOnly: false })).toBe(
      "Approve the command lets this agent run it once: its calls that use the same service as this request go through without asking, for 15 minutes at most. OneCLI cannot check what the command does.",
    );
  });

  it("the words follow the API's word for the request, never its method", () => {
    // A Git LFS download is a POST that only reads.
    const download = {
      commandReadsOnly: true,
      request: { method: "POST" },
    };
    expect(approveCommandWords(download)).toContain("its reads that use");
    // A GET the gateway judged to act.
    const acts = { commandReadsOnly: false, request: { method: "GET" } };
    expect(approveCommandWords(acts)).toContain("its calls that use");
  });
});
