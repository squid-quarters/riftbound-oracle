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

  it("uploads the validated Pages tar directly with an immutable action", () => {
    const { build, deploy } = workflows["pages.yml"].jobs;
    const steps: { name?: string; uses?: string; run?: string; with?: unknown }[] = build.steps;
    const driftIndex = steps.findIndex(
      step => step.name === "Refuse to publish a site that has drifted from its corpus",
    );
    const archiveIndex = steps.findIndex(step => step.name === "Archive the Pages site");
    const uploadIndex = steps.findIndex(step => step.uses?.startsWith("actions/upload-artifact@"));
    expect(driftIndex).toBeGreaterThanOrEqual(0);
    expect(archiveIndex).toBeGreaterThan(driftIndex);
    expect(uploadIndex).toBeGreaterThan(archiveIndex);
    expect(steps[archiveIndex].run).toContain(
      '--directory site -cf "$RUNNER_TEMP/artifact.tar"',
    );
    expect(steps[archiveIndex].run).toContain("--dereference --hard-dereference");
    expect(steps[archiveIndex].run).toContain("--exclude=.git --exclude=.github .");
    expect(steps.some(step => step.uses?.startsWith("actions/upload-pages-artifact@"))).toBe(false);
    expect(steps[uploadIndex].uses).toMatch(/^actions\/upload-artifact@[a-f0-9]{40}$/);
    expect(steps[uploadIndex].with).toEqual({
      name: "github-pages",
      path: "${{ runner.temp }}/artifact.tar",
      "retention-days": 1,
      "if-no-files-found": "error",
    });
    expect(deploy.needs).toBe("build");
    expect(deploy.steps).toEqual([
      expect.objectContaining({
        uses: expect.stringMatching(/^actions\/deploy-pages@[a-f0-9]{40}$/),
        with: { artifact_name: "github-pages" },
      }),
    ]);
  });

  it("does not regenerate from a manually selected noncanonical ref", () => {
    const watch = workflows["watch.yml"];
    expect(watch.jobs.detect.if).toBe("github.ref == 'refs/heads/main'");
    expect(watch.jobs.regenerate.if).toBe(
      "github.ref == 'refs/heads/main' && (needs.detect.outputs.changed == 'true' || inputs.force)",
    );
  });
});
