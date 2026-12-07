import { describe, expect, it } from "vitest";
import { createProjectBody, updateProjectBody } from "@/lib/project-form";

const form = (values: Record<string, string>): FormData => {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
};

describe("createProjectBody", () => {
  it("reicht Ticketsystem und Label durch", () => {
    const body = createProjectBody(form({ name: "A", repoUrl: "https://github.com/a/b", scmPlugin: "scm", trackerPlugin: "@quine/plugin-tracker-github-issues", intakeLabel: " bitte ", maxParallelRuns: "3" }));
    expect(body).toMatchObject({ name: "A", trackerPlugin: "@quine/plugin-tracker-github-issues", intakeLabel: "bitte", maxParallelRuns: 3, automation: "suggest" });
  });

  it("ohne Ticketsystem und ohne Label bleiben beide Felder weg (Standards des Servers)", () => {
    const body = createProjectBody(form({ name: "A", repoUrl: "r", scmPlugin: "s", trackerPlugin: "", intakeLabel: "" }));
    expect(body).not.toHaveProperty("trackerPlugin");
    expect(body).not.toHaveProperty("intakeLabel");
  });
});

describe("updateProjectBody", () => {
  it("setzt das Ticketsystem; die leere Auswahl entfernt es (null)", () => {
    const base = { id: "p", name: "A", automation: "suggest", maxParallelRuns: "2", intakeLabel: "quine" };
    expect(updateProjectBody(form({ ...base, trackerPlugin: "t" }))).toMatchObject({ trackerPlugin: "t", intakeLabel: "quine", maxParallelRuns: 2 });
    expect(updateProjectBody(form({ ...base, trackerPlugin: "" }))).toMatchObject({ trackerPlugin: null });
  });
});
