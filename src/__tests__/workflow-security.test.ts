import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import YAML from "yaml";

const directory = resolve(import.meta.dirname, "../../.github/workflows");
const workflows = Object.fromEntries(
  readdirSync(directory).filter(name => name.endsWith(".yml")).map(name => [
    name, YAML.parse(readFileSync(resolve(directory, name), "utf-8")),
  ]),
);

describe("workflow trust boundaries", () => {
  it("keeps the Python 3.9 floor on a supported runner image", () => {
    expect(workflows["ci.yml"].jobs.skill["runs-on"]).toBe("ubuntu-24.04");
    expect(workflows["ci.yml"].jobs.skill.strategy.matrix.python).toContain("3.9");
    expect(workflows["watch.yml"].jobs.regenerate["runs-on"]).toBe("ubuntu-24.04");
  });
  for (const [name, workflow] of Object.entries(workflows)) {
    it(`${name} uses immutable action revisions`, () => {
      for (const job of Object.values(workflow.jobs) as { steps: { uses?: string }[] }[]) {
        for (const step of job.steps) {
          if (step.uses) expect(step.uses).toMatch(/^[\w-]+\/[\w-]+@[a-f0-9]{40}$/);
        }
      }
    });
  }

  it("grants Pages publication privileges only to deployment", () => {
    const pages = workflows["pages.yml"];
    expect(pages.permissions).toEqual({ contents: "read" });
    expect(pages.jobs.build.permissions).toEqual({
      contents: "read",
      pages: "read",
    });
    expect(pages.jobs.deploy.permissions).toEqual({ pages: "write", "id-token": "write" });
    expect(pages.jobs.build.if).toBe("github.ref == 'refs/heads/main'");
    expect(pages.jobs.deploy.if).toBe("github.ref == 'refs/heads/main'");
  });

  it("does not regenerate from a manually selected noncanonical ref", () => {
    const watch = workflows["watch.yml"];
    expect(watch.jobs.detect.if).toBe("github.ref == 'refs/heads/main'");
    expect(watch.jobs.regenerate.if).toBe(
      "github.ref == 'refs/heads/main' && (needs.detect.outputs.changed == 'true' || inputs.force)",
    );
  });
});
