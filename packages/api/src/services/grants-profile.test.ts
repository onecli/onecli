import { describe, expect, it } from "vitest";
import { catalogToolIds } from "../apps/app-permissions/validate";
import { defaultConnectionGrant } from "./grants-compile";
import {
  connectionGrantToWrite,
  grantOfPermissions,
  permissionsOfWrite,
  samePermissions,
  writeOfPermissions,
} from "./grants-profile";
import { itemPermissionsFrom } from "./permission-service";

const GH = "github";
const tools = catalogToolIds(GH);
const [t1, t2] = tools;
const item = { table: "connection" as const, id: "c1", provider: GH };

describe("a tool's own level wins over the item's base", () => {
  it("a never base with no tool rows is never on every tool (switch off)", () => {
    const p = permissionsOfWrite(item, { item: "never", tools: [] });
    expect(p.item).toBe("never");
    expect(p.tools.every((t) => t.level === "never")).toBe(true);
  });

  it("a never base with tool rows lets those tools through", () => {
    if (!t1) throw new Error("no tools");
    const p = permissionsOfWrite(item, {
      item: "never",
      tools: [{ tool: t1, level: "allow" }],
    });
    expect(p.tools.find((t) => t.tool === t1)?.level).toBe("allow");
    expect(
      p.tools.filter((t) => t.tool !== t1).every((t) => t.level === "never"),
    ).toBe(true);
  });

  it("reads the same through itemPermissionsFrom as the gateway order", () => {
    if (!t1) throw new Error("no tools");
    const read = itemPermissionsFrom(item, [
      {
        action: "allow",
        requireApproval: false,
        targets: [
          {
            kind: "connection",
            secretId: null,
            appConnectionId: "c1",
            appTools: [t1],
          },
        ],
      },
      {
        action: "block",
        requireApproval: false,
        targets: [
          {
            kind: "connection",
            secretId: null,
            appConnectionId: "c1",
            appTools: [],
          },
        ],
      },
    ]);
    expect(read.tools.find((t) => t.tool === t1)?.level).toBe("allow");
  });
});

describe("a grant as a vault permission, and back", () => {
  it("full is the base at allow, and reads back as full", () => {
    const w = connectionGrantToWrite(
      GH,
      { access: "full" },
      { stricterCatchAll: false },
    );
    expect(w).toEqual({ item: "allow", tools: [] });
    expect(grantOfPermissions(GH, permissionsOfWrite(item, w))?.access).toBe(
      "full",
    );
  });

  it("custom keeps allowed, ask and the rest, with one catch-all as the base", () => {
    if (!t1 || !t2) throw new Error("no tools");
    const w = connectionGrantToWrite(
      GH,
      {
        access: "custom",
        allow: [t1],
        ask: [t2],
        otherReads: "never",
        otherWrites: "never",
      },
      { stricterCatchAll: false },
    );
    expect(w.item).toBe("never");
    expect(w.tools).toEqual(
      expect.arrayContaining([
        { tool: t1, level: "allow" },
        { tool: t2, level: "ask" },
      ]),
    );
    // The rest are at the base: no rows of their own.
    expect(w.tools).toHaveLength(2);
    const back = grantOfPermissions(GH, permissionsOfWrite(item, w));
    expect(back).toMatchObject({
      access: "custom",
      allow: [t1],
      ask: [t2],
      otherReads: "never",
      otherWrites: "never",
    });
  });

  it("refuses two different catch-alls, unless stricter is asked for", () => {
    if (!t1) throw new Error("no tools");
    const grant = {
      access: "custom" as const,
      allow: [t1],
      ask: [],
      otherReads: "allow" as const,
      otherWrites: "ask" as const,
    };
    expect(() =>
      connectionGrantToWrite(GH, grant, { stricterCatchAll: false }),
    ).toThrow(/share one level/);
    expect(
      connectionGrantToWrite(GH, grant, { stricterCatchAll: true }).item,
    ).toBe("ask");
  });

  it("the default attach maps, and a second write of it reads the same", () => {
    const w = connectionGrantToWrite(GH, defaultConnectionGrant(GH), {
      stricterCatchAll: true,
    });
    const p = permissionsOfWrite(item, w);
    expect(
      samePermissions(p, permissionsOfWrite(item, writeOfPermissions(p))),
    ).toBe(true);
  });

  it("nothing set reads as not attached", () => {
    expect(
      grantOfPermissions(
        GH,
        permissionsOfWrite(item, { item: null, tools: [] }),
      ),
    ).toBeNull();
    expect(
      grantOfPermissions(
        GH,
        permissionsOfWrite(item, { item: "never", tools: [] }),
      ),
    ).toBeNull();
  });
});
