import { describe, expectTypeOf, it } from "vitest";
import type { RunView } from "../src/lib/types";

describe("RunView: Agent und Hash je Lauf (0036 A)", () => {
  it("trägt Projekt, Rolle, Agent-ID und Hash als optionale Felder", () => {
    expectTypeOf<RunView["agentId"]>().toEqualTypeOf<string | undefined>();
    expectTypeOf<RunView["hash"]>().toEqualTypeOf<string | undefined>();
    expectTypeOf<RunView["role"]>().toEqualTypeOf<string | undefined>();
    expectTypeOf<RunView["projectId"]>().toEqualTypeOf<string | undefined>();
  });
});
