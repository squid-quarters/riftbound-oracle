import { describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const modes = ["valid", "second-selftest", "corrupt", "wrong-root", "symlink", "duplicate", "staging-failure", "activation-failure", "after-backup", "after-activation"];

describe("transactional skill installation", () => {
  for (const mode of modes) {
    it(`${mode}: verifies the complete selection before replacing existing skills`, () => {
      const root = mkdtempSync(join(tmpdir(), "oracle-recovery-"));
      try {
        const target = join(root, "installed");
        const fixture = join(root, "fixture");
        const bin = join(root, "bin");
        mkdirSync(fixture); mkdirSync(bin);
        for (const skill of ["rules-report", "deck-lab"]) {
          mkdirSync(join(target, skill), { recursive: true });
          writeFileSync(join(target, skill, "previous"), `${skill} original`);
        }
        execFileSync("python3", ["-c", `
import hashlib, os, stat, sys, zipfile
root, mode = sys.argv[1:]
for skill, cli in [('rules-report', 'rules_cli.py'), ('deck-lab', 'deck_cli.py')]:
    path = os.path.join(root, 'riftbound-' + skill + '-v1.2.1.zip')
    if mode == 'corrupt' and skill == 'deck-lab':
        open(path, 'wb').write(b'not a zip')
    else:
        with zipfile.ZipFile(path, 'w') as z:
            base = 'unexpected' if mode == 'wrong-root' and skill == 'deck-lab' else skill
            body = 'raise SystemExit(8)' if mode == 'second-selftest' and skill == 'deck-lab' else 'print("candidate selftest passed")'
            z.writestr(base + '/lib/' + cli, body)
            if skill == 'deck-lab':
                if mode == 'symlink':
                    i = zipfile.ZipInfo(skill + '/link'); i.create_system = 3; i.external_attr = (stat.S_IFLNK | 0o777) << 16
                    z.writestr(i, 'lib/deck_cli.py')
                if mode == 'duplicate': z.writestr(base + '/lib/' + cli, 'print("duplicate")')
    digest = hashlib.sha256(open(path, 'rb').read()).hexdigest()
    open(path + '.sha256', 'w').write(digest + '  ' + os.path.basename(path) + '\\n')
`, fixture, mode]);
        writeFileSync(join(bin, "curl"), `#!/bin/sh
file="\${2##*/}"
cp "$FIXTURE_DIR/$file" "$4"
`);
        chmodSync(join(bin, "curl"), 0o755);
        // Inject a real rename failure after the first skill was activated.
        // Python's normal module hook is confined to this synthetic process.
        if (["staging-failure", "activation-failure", "after-backup", "after-activation"].includes(mode)) {
          writeFileSync(join(fixture, "sitecustomize.py"), `
import os
_original = os.replace
_original_mkdir = os.mkdir
def mkdir(path, *args, **kwargs):
    if '${mode}' == 'staging-failure' and str(path).endswith('/staged'):
        raise OSError('fixture staging directory failure')
    return _original_mkdir(path, *args, **kwargs)
os.mkdir = mkdir
def replace(source, destination, *args, **kwargs):
    if '${mode}' == 'activation-failure' and str(destination).endswith('/installed/deck-lab') and '/staged/' in str(source):
        raise OSError('fixture activation failure')
    result = _original(source, destination, *args, **kwargs)
    if '${mode}' == 'after-backup' and str(destination).endswith('/backups/deck-lab'):
        raise KeyboardInterrupt('fixture signal after backup rename')
    if '${mode}' == 'after-activation' and str(destination).endswith('/installed/deck-lab') and '/staged/' in str(source):
        raise KeyboardInterrupt('fixture signal after activation rename')
    return result
os.replace = replace
`);
        }
        const result = spawnSync("sh", [resolve("install.sh"), "--version", "v1.2.1", "--dir", target, "--force"], {
          encoding: "utf-8", timeout: 10000, killSignal: "SIGKILL",
          env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FIXTURE_DIR: fixture, ...(["staging-failure", "activation-failure", "after-backup", "after-activation"].includes(mode) ? { PYTHONPATH: fixture } : {}) },
        });
        if (mode === "valid") {
          expect(result.status, result.stderr).toBe(0);
          expect(result.stdout).toContain("candidate selftest passed");
          for (const skill of ["rules-report", "deck-lab"]) expect(existsSync(join(target, skill, "previous"))).toBe(false);
        } else {
          expect(result.status, result.stdout).not.toBe(0);
          for (const skill of ["rules-report", "deck-lab"]) expect(readFileSync(join(target, skill, "previous"), "utf-8")).toBe(`${skill} original`);
          expect(existsSync(join(root, "outside"))).toBe(false);
          expect(existsSync(join(target, "outside"))).toBe(false);
        }
        expect(readdirSync(target).sort()).toEqual(["deck-lab", "rules-report"]);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });
  }
});
