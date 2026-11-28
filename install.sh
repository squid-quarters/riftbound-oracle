#!/bin/sh
# Install the Riftbound Oracle skills.
#
#   curl -fsSL https://raw.githubusercontent.com/gear-null/riftbound-oracle/main/install.sh | sh
#
# Or, if you would rather read it first (you should):
#   curl -fsSL .../install.sh -o install.sh && less install.sh && sh install.sh
#
# Installs both skills by default:
#   rules-report  answers rules questions with mechanically verified citations
#   deck-lab      builds and tests decks against real tournament lists
#
# Options:
#   --skill <name>   just one of them (rules-report | deck-lab)
#   --dir <path>     where to install (default: .claude/skills)
#   --version <tag>  a specific release (default: latest)
#   --force          overwrite an existing install
#   --no-verify      skip the selftest (not recommended)
#
# POSIX sh on purpose: this has to run under dash, busybox and macOS's old bash.

set -eu

REPO="gear-null/riftbound-oracle"
# Space-separated so this stays POSIX sh — no arrays.
SKILLS="rules-report deck-lab"
DIR="${RIFTBOUND_SKILL_DIR:-.claude/skills}"
VERSION="latest"
FORCE=0
VERIFY=1

say()  { printf '%s\n' "$*"; }
warn() { printf '\033[33m%s\033[0m\n' "$*" >&2; }
die()  { printf '\033[31merror: %s\033[0m\n' "$*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --skill)
      case "${2:?--skill needs a name}" in
        rules-report|deck-lab) SKILLS="$2" ;;
        *) die "unknown skill: $2 (known: rules-report, deck-lab)" ;;
      esac
      shift 2 ;;
    --dir)        DIR="${2:?--dir needs a path}"; shift 2 ;;
    --version)    VERSION="${2:?--version needs a tag}"; shift 2 ;;
    --force)      FORCE=1; shift ;;
    --no-verify)  VERIFY=0; shift ;;
    -h|--help)    sed -n '2,26p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *)            die "unknown option: $1 (try --help)" ;;
  esac
done

need() { command -v "$1" >/dev/null 2>&1 || die "$1 is required but not installed"; }
need curl

# --- Python floor -----------------------------------------------------------
# The skill is pure Python and needs 3.9+. Checking now beats a TypeError from
# inside the selftest, which is what a too-old interpreter used to produce.
PY=""
for candidate in python3 python; do
  if command -v "$candidate" >/dev/null 2>&1 &&
     "$candidate" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3,9) else 1)' 2>/dev/null; then
    PY="$candidate"; break
  fi
done
[ -n "$PY" ] || die "Python 3.9+ is required. Found: $(python3 --version 2>&1 || echo none)"

# --- Resolve the release ----------------------------------------------------
if [ "$VERSION" = "latest" ]; then
  say "Finding the latest release..."
  # Follow the redirect rather than parsing the API, so this needs no token and
  # no jq, and cannot be rate-limited into failing on a bad JSON parse.
  RESOLVED=$(curl -fsSLI -o /dev/null -w '%{url_effective}' \
    "https://github.com/$REPO/releases/latest" 2>/dev/null) \
    || die "could not reach GitHub"
  VERSION="${RESOLVED##*/}"
  case "$VERSION" in v*) ;; *) die "could not determine the latest version (got '$VERSION')" ;; esac
fi
"$PY" - "$VERSION" <<'PYVERSION'
import re
import sys
if not re.fullmatch(r"v[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?", sys.argv[1]):
    raise SystemExit("Provide a release tag such as v1.2.1; unsafe version rejected")
PYVERSION
BASE="https://github.com/$REPO/releases/download/$VERSION"

TMP=$(mktemp -d)
trap 'rm -rf -- "$TMP"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# The selftest each skill ships under lib/. Kept beside the skill list so adding
# a skill is one line in each place rather than a new branch in the installer.
selftest_for() {
  case "$1" in
    rules-report) echo "rules_cli.py" ;;
    deck-lab)     echo "deck_cli.py" ;;
    *)            die "unknown skill: $1 (known: rules-report, deck-lab)" ;;
  esac
}

# Refuse before downloading anything we would only throw away.
for SKILL in $SKILLS; do
  selftest_for "$SKILL" >/dev/null
  TARGET="$DIR/$SKILL"
  if [ -L "$TARGET" ]; then die "refusing linked skill target: $TARGET"; fi
  if [ -e "$TARGET" ] && [ "$FORCE" -ne 1 ]; then
    OLD=$([ -f "$TARGET/SKILL-VERSION.json" ] &&
          sed -n 's/.*"version"[^"]*"\([^"]*\)".*/\1/p' "$TARGET/SKILL-VERSION.json" || echo "unknown")
    die "$TARGET already exists (version $OLD). Re-run with --force to replace it."
  fi
done

INSTALLED=""
for SKILL in $SKILLS; do
  say "Installing $SKILL $VERSION"
  TARGET="$DIR/$SKILL"
  ASSET="riftbound-$SKILL-$VERSION.zip"

  # --- Download and verify --------------------------------------------------
  curl -fsSL "$BASE/$ASSET" -o "$TMP/$ASSET" || die "download failed: $BASE/$ASSET"

  curl -fsSL "$BASE/$ASSET.sha256" -o "$TMP/$ASSET.sha256" \
    || die "published checksum unavailable for $ASSET — refusing to install"
  EXPECTED=$(cut -d' ' -f1 < "$TMP/$ASSET.sha256")
  # Python 3.9+ was checked above. Its standard-library SHA-256 avoids a
  # platform-dependent hash-tool fallback that could silently skip integrity.
  ACTUAL=$("$PY" - "$TMP/$ASSET" <<'PYHASH'
import hashlib
import sys
with open(sys.argv[1], "rb") as archive:
    digest = hashlib.sha256()
    for chunk in iter(lambda: archive.read(1024 * 1024), b""):
        digest.update(chunk)
print(digest.hexdigest())
PYHASH
  ) || die "could not hash $ASSET — refusing to install"
  if [ "$ACTUAL" != "$EXPECTED" ]; then
    die "checksum mismatch for $ASSET
Refusing to install. Report this at https://github.com/$REPO/issues"
  fi
  say "Checksum verified."

done

# All downloads must pass integrity before any archive is unpacked. Stage and
# verify the entire selection, then activate on the destination filesystem.
"$PY" - "$DIR" "$TMP" "$VERSION" "$VERIFY" "$FORCE" $SKILLS <<'PYINSTALL'
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import zipfile

root = Path(sys.argv[1]).absolute()
downloads = Path(sys.argv[2])
version, verify, force = sys.argv[3:6]
skills = sys.argv[6:]
clis = {"rules-report": "rules_cli.py", "deck-lab": "deck_cli.py"}
root.mkdir(parents=True, exist_ok=True)
lock = root / ".riftbound-install.lock"
try:
    lock.mkdir()
except FileExistsError:
    raise SystemExit("Another install or interrupted transaction holds " + str(lock) +
                     ". Inspect .riftbound-install-* backups before removing this lock.")
transaction = None
originals = {}
activation_started = False
retain = False
committed = lock / "committed"

def interrupted(signum, frame):
    raise KeyboardInterrupt("installation interrupted")

signal.signal(signal.SIGTERM, interrupted)
signal.signal(signal.SIGINT, interrupted)

try:
    transaction = Path(tempfile.mkdtemp(prefix=".riftbound-install-", dir=root))
    staged = transaction / "staged"
    backups = transaction / "backups"
    staged.mkdir()
    backups.mkdir()
    (lock / "transaction").write_text(str(transaction) + "\n")
    # Refuse linked/non-directory targets even with --force. The explicit
    # installation root is trusted; this is not isolation from a same-user race.
    for skill in skills:
        target = root / skill
        if target.is_symlink() or (target.exists() and not target.is_dir()):
            raise ValueError("unsafe existing skill target: " + str(target))
        originals[skill] = target.exists()
        if target.exists() and force != "1":
            raise ValueError("skill already exists: " + str(target))
        archive = downloads / ("riftbound-" + skill + "-" + version + ".zip")
        with zipfile.ZipFile(archive) as source:
            entries = source.infolist()
            if len(entries) > 25000 or sum(i.file_size for i in entries) > 256 * 1024 * 1024:
                raise ValueError("archive exceeds installation resource limits")
            seen = set()
            for entry in entries:
                name = entry.orig_filename
                parts = PurePosixPath(name).parts
                mode = entry.external_attr >> 16
                kind = stat.S_IFMT(mode)
                if (not parts or parts[0] != skill or name.startswith("/") or
                    "\\" in name or ":" in name or "\x00" in name or any(p in (".", "..", "") for p in name.rstrip("/").split("/")) or
                    kind not in (0, stat.S_IFREG, stat.S_IFDIR) or entry.flag_bits & 1):
                    raise ValueError("unsafe archive member: " + repr(name))
                canonical = "/".join(parts)
                if canonical in seen:
                    raise ValueError("duplicate archive member: " + repr(name))
                seen.add(canonical)
                destination = staged.joinpath(*parts)
                if entry.is_dir():
                    destination.mkdir(parents=True, exist_ok=True)
                else:
                    destination.parent.mkdir(parents=True, exist_ok=True)
                    with source.open(entry) as content, destination.open("xb") as output:
                        shutil.copyfileobj(content, output, 1024 * 1024)
        cli = staged / skill / "lib" / clis[skill]
        if not cli.is_file():
            raise ValueError("archive did not contain " + skill + "/lib/" + clis[skill])
        if verify == "1":
            result = subprocess.run([sys.executable, str(cli), "selftest"], cwd=cli.parent,
                                    stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                    text=True, timeout=180)
            if result.returncode:
                raise ValueError(skill + "'s selftest did not pass — this install is not trustworthy\n" + result.stdout[-4000:])
            print("  " + (result.stdout.splitlines()[-1] if result.stdout else skill + " selftest passed"))
    (transaction / "journal.json").write_text(json.dumps({"originals": originals}) + "\n")
    activation_started = True
    for skill in skills:
        target = root / skill
        if target.exists():
            os.replace(target, backups / skill)
        os.replace(staged / skill, target)
    committed.touch(exist_ok=False)
except BaseException as error:
    # A signal may arrive immediately AFTER a successful rename, before the
    # next step begins. Before commit, recover from the backup paths and
    # pre-recorded original selection.
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    try:
        if activation_started and not committed.exists():
            for skill in reversed(skills):
                target = root / skill
                backup = backups / skill
                if backup.exists():
                    if target.exists():
                        shutil.rmtree(target)
                    os.replace(backup, target)
                elif not originals[skill] and target.exists():
                    shutil.rmtree(target)
            (lock / "rolled-back").touch(exist_ok=False)
    except BaseException as recovery_error:
        retain = True
        print("Recovery incomplete; preserve " + str(transaction) + ": " + str(recovery_error), file=sys.stderr)
    if committed.exists():
        print("Installation committed before interruption: " + str(error), file=sys.stderr)
    else:
        print("Installation failed: " + str(error), file=sys.stderr)
    raise SystemExit(1)
finally:
    # Activation has either completed or rolled back. Repeated signals must
    # not interrupt recovery/cleanup and discard an unidentified backup.
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    if not retain:
        if transaction is not None:
            shutil.rmtree(transaction)
        shutil.rmtree(lock)
PYINSTALL

INSTALLED="$SKILLS"

say ""
for SKILL in $INSTALLED; do say "Installed $DIR/$SKILL"; done
say ""
case "$DIR" in
  *.claude/skills*)
    say "Claude Code will pick these up automatically. Try:"
    case "$INSTALLED" in
      *rules-report*) say "  \"Does a countered Flow spell still get banished?\"" ;;
    esac
    case "$INSTALLED" in
      *deck-lab*)     say "  \"Build me an aggressive Irelia deck and test it against the meta\"" ;;
    esac ;;
  *)
    say "Point your agent at $DIR/<skill>/SKILL.md and give it shell access to that skill's lib/." ;;
esac
say ""
say "Other agents: these are plain folders of Python and data. Move them wherever your"
say "agent takes skills, or re-run with --dir <path>."
