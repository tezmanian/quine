import { describe, expect, it } from "vitest";
import { SandboxError } from "@quine/plugin-sandbox-docker";
import { isDockerEnvironmentError } from "./docker-ready.js";

describe("isDockerEnvironmentError", () => {
  it.each(["create_failed", "docker_unavailable", "image_failed"] as const)("überspringt %s", (code) => {
    expect(isDockerEnvironmentError(new SandboxError(code, "x"))).toBe(true);
  });

  it("überspringt andere SandboxError-Codes nicht", () => {
    expect(isDockerEnvironmentError(new SandboxError("exec_failed" as never, "x"))).toBe(false);
  });

  it("überspringt weder normale Fehler noch Nachahmer noch Nicht-Fehler", () => {
    expect(isDockerEnvironmentError(new Error("image_failed"))).toBe(false);
    expect(isDockerEnvironmentError({ code: "image_failed", message: "x" })).toBe(false);
    expect(isDockerEnvironmentError(undefined)).toBe(false);
    expect(isDockerEnvironmentError("image_failed")).toBe(false);
  });
});
