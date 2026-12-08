import { describe, expect, it } from "vitest";
import { blockedTasks } from "@/lib/task-blocking";
import type { TaskView } from "@/lib/types";

const t = (id: string, dependsOn: string[], status: TaskView["status"] = "new"): TaskView => ({ id, projectId: "p", title: `T ${id}`, body: "", source: { kind: "chat" }, status, priority: 2, dependsOn, createdAt: "", updatedAt: "", blockedBy: [] });

describe("Blockiert", () => {
  it("nennt Aufgaben, die auf diese warten", () => {
    expect(blockedTasks("a", [t("a", []), t("b", ["a"]), t("c", ["x"])])).toEqual([{ id: "b", title: "T b", status: "new" }]);
  });
  it("lässt erledigte Aufgaben aus", () => {
    expect(blockedTasks("a", [t("b", ["a"], "done"), t("c", ["a"], "failed")]).map((x) => x.id)).toEqual(["c"]);
  });
  it("keine Selbstreferenz", () => {
    expect(blockedTasks("a", [t("a", ["a"])])).toEqual([]);
  });
  it("leere Liste", () => {
    expect(blockedTasks("a", [])).toEqual([]);
  });
});
