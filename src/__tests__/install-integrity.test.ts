import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

describe("installer download integrity", () => {
  for (const mode of ["missing", "malformed", "mismatch", "valid"]) {
    it(`${mode} checksum ${mode === "valid" ? "installs" : "preserves the existing skill"}`, () => {
      const root = mkdtempSync(join(tmpdir(), "oracle-integrity-"));
      try {
        const source = join(root, "source");
        const target = join(root, "installed");
        const bin = join(root, "bin");
        mkdirSync(join(source, "rules-report/lib"), { recursive: true });
        writeFileSync(join(source, "rules-report/lib/rules_cli.py"), 'print("fixture selftest passed")\n');
        mkdirSync(join(target, "rules-report"), { recursive: true });
        writeFileSync(join(target, "rules-report/previous"), "keep me");
        mkdirSync(bin);
        const archive = join(root, "fixture.zip");
        execFileSync("zip", ["-qr", archive, "rules-report"], { cwd: source });
        const digest = createHash("sha256").update(readFileSync(archive)).digest("hex");
        const checksum = mode === "malformed" ? "not-a-digest" : mode === "mismatch" ? "0".repeat(64) : digest;
        writeFileSync(join(bin, "curl"), `#!/bin/sh
case "$2" in
  *.sha256)
    [ "$FIXTURE_MODE" != missing ] || exit 22
    printf '%s  fixture.zip\\n' "$FIXTURE_CHECKSUM" > "$4" ;;
  *) cp "$FIXTURE_ARCHIVE" "$4" ;;
esac
`);
        chmodSync(join(bin, "curl"), 0o755);
        const result = spawnSync("sh", [resolve("install.sh"), "--skill", "rules-report", "--version", "v1.2.1", "--dir", target, "--force"], {
          encoding: "utf-8",
          env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FIXTURE_MODE: mode, FIXTURE_CHECKSUM: checksum, FIXTURE_ARCHIVE: archive },
        });
        if (mode === "valid") {
          expect(result.status, result.stderr).toBe(0);
          expect(result.stdout).toContain("fixture selftest passed");
          expect(existsSync(join(target, "rules-report/lib/rules_cli.py"))).toBe(true);
        } else {
          expect(result.status, result.stdout).not.toBe(0);
          expect(readFileSync(join(target, "rules-report/previous"), "utf-8")).toBe("keep me");
          expect(existsSync(join(target, "rules-report/lib"))).toBe(false);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});
