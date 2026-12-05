import { describe, expect, it, vi } from "vitest";
import type { FactoryEvent } from "@factory/plugin-sdk";
import { TypedEventBus } from "../src/index.js";

const statusEvent: FactoryEvent = { type: "task.status", taskId: "t1", status: "planning", via: "triaged" };
const approvalEvent: FactoryEvent = { type: "approval.requested", runId: "r1", action: "git push", risk: "high" };

describe("TypedEventBus", () => {
  it("stellt synchron und nur an passende Abonnenten zu", () => {
    const bus = new TypedEventBus();
    const seen: string[] = [];
    bus.on("task.status", (e) => seen.push(`status:${e.taskId}:${e.status}`));
    bus.on("approval.requested", (e) => seen.push(`approval:${e.action}`));
    bus.emit(statusEvent);
    expect(seen).toEqual(["status:t1:planning"]); // schon da: synchron
    bus.emit(approvalEvent);
    expect(seen).toEqual(["status:t1:planning", "approval:git push"]);
  });

  it("onAny bekommt alle Ereignisse in Reihenfolge", () => {
    const bus = new TypedEventBus();
    const any = vi.fn();
    bus.onAny(any);
    bus.emit(statusEvent);
    bus.emit(approvalEvent);
    expect(any.mock.calls.map((c) => (c[0] as FactoryEvent).type)).toEqual(["task.status", "approval.requested"]);
  });

  it("Abbestellen wirkt, auch während der Zustellung", () => {
    const bus = new TypedEventBus();
    const second = vi.fn();
    const off1 = bus.on("task.status", () => off2());
    const off2 = bus.on("task.status", second);
    bus.emit(statusEvent); // Kopie der Liste: second läuft noch dieses eine Mal
    bus.emit(statusEvent);
    expect(second).toHaveBeenCalledTimes(1);
    off1();
    expect(bus.listenerCount()).toBe(0);
  });

  it("once feuert genau einmal", () => {
    const bus = new TypedEventBus();
    const h = vi.fn();
    bus.once("task.status", h);
    bus.emit(statusEvent);
    bus.emit(statusEvent);
    expect(h).toHaveBeenCalledTimes(1);
    expect(bus.listenerCount("task.status")).toBe(0);
  });

  it("ein fehlerhafter Abonnent hält die anderen nicht auf; Fehler kommen danach", () => {
    const bus = new TypedEventBus();
    const after = vi.fn();
    bus.on("task.status", () => {
      throw new Error("kaputt");
    });
    bus.on("task.status", after);
    expect(() => bus.emit(statusEvent)).toThrow("kaputt");
    expect(after).toHaveBeenCalledTimes(1);

    bus.onAny(() => {
      throw new Error("auch kaputt");
    });
    expect(() => bus.emit(statusEvent)).toThrow(AggregateError);
  });

  it("onError fängt Fehler ab, emit wirft dann nicht", () => {
    const onError = vi.fn();
    const bus = new TypedEventBus({ onError });
    bus.on("task.status", () => {
      throw new Error("kaputt");
    });
    expect(() => bus.emit(statusEvent)).not.toThrow();
    expect(onError).toHaveBeenCalledWith(expect.any(Error), statusEvent);
  });

  it("ist als EventBus des SDK verwendbar", () => {
    const bus = new TypedEventBus();
    const h = vi.fn();
    bus.on("task.created", h);
    const asSdk: { emit(e: FactoryEvent): void } = bus;
    asSdk.emit({
      type: "task.created",
      task: {
        id: "t1",
        projectId: "p1",
        title: "T",
        body: "",
        source: { kind: "chat" },
        status: "new",
        priority: 0,
        dependsOn: [],
        createdAt: "2026-12-05T00:00:00.000Z",
        updatedAt: "2026-12-05T00:00:00.000Z",
      },
    });
    expect(h).toHaveBeenCalledTimes(1);
  });
});
