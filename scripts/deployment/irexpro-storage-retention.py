#!/usr/bin/env python3
"""Bounded iRexPro temporary-package cleanup, never a release or data pruner."""
import argparse
import base64
import csv
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import time

TEMP = Path("/tmp")
LOCK = Path("/run/lightworld-irexpro-cache-prune.lock")
RELEASE_ROOT = Path("/home/lightworld/irexpro-artifacts/hosted-runtime/releases")
PACKAGE_PATTERNS = {
    r"irexpro-ruff-ci\.[A-Za-z0-9]+": frozenset({"ruff"}),
    r"irexpro-pytest-ci\.[A-Za-z0-9]+": frozenset(
        {"pytest", "pytest_asyncio", "iniconfig", "packaging", "pluggy"}
    ),
}
EMPTY_PATTERN = r"irexpro-(?:apk-(?:audit-\d+|main|\d+)|mt5-v\d+)"
MIN_AGE = 7 * 86400


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def ancestors():
    pids = {os.getpid()}
    pid = os.getpid()
    while pid > 1:
        try:
            pid = int(Path("/proc", str(pid), "status").read_text().split("PPid:")[1].split()[0])
        except (FileNotFoundError, ProcessLookupError):
            break
        pids.add(pid)
    return pids


def references(path):
    """Do not ignore actual references, even from our own ancestors."""
    prefix = os.fsencode(str(path))
    our_pids = ancestors()
    for proc in Path("/proc").iterdir():
        if not proc.name.isdigit():
            continue
        try:
            if int(proc.name) not in our_pids and prefix in (proc / "cmdline").read_bytes():
                return True
            for name in ("cwd", "exe", "root"):
                try:
                    value = os.fsencode(os.readlink(proc / name))
                    if value == prefix or value.startswith(prefix + b"/"):
                        return True
                except (FileNotFoundError, ProcessLookupError):
                    continue
            for fd in (proc / "fd").iterdir():
                try:
                    value = os.fsencode(os.readlink(fd))
                    if value == prefix or value.startswith(prefix + b"/"):
                        return True
                except (FileNotFoundError, ProcessLookupError):
                    continue
            if prefix + b"/" in (proc / "maps").read_bytes():
                return True
        except (FileNotFoundError, ProcessLookupError):
            continue
        except PermissionError:
            raise ValueError("process inventory incomplete") from None
    return False


def is_mounted(path):
    for line in Path("/proc/self/mountinfo").read_text().splitlines():
        mount = re.sub(r"\\([0-7]{3})", lambda m: chr(int(m.group(1), 8)), line.split()[4])
        if mount == str(path) or mount.startswith(str(path) + "/"):
            return True
    return False


def scan_tree(path):
    meta = path.lstat()
    require(stat.S_ISDIR(meta.st_mode) and not path.is_symlink(), "not a directory")
    require(meta.st_uid == os.geteuid() and meta.st_mode & 0o022 == 0, "unsafe owner/mode")
    require(path.resolve(strict=True) == path, "noncanonical path")
    require(time.time() - meta.st_mtime >= MIN_AGE, "temporary path too recent")
    entries = [path, *path.rglob("*")]
    for item in entries:
        m = item.lstat()
        require(m.st_uid == meta.st_uid and m.st_dev == meta.st_dev, "owner/device mismatch")
        require(stat.S_ISDIR(m.st_mode) or stat.S_ISREG(m.st_mode), "unexpected file type")
        require(m.st_mode & 0o022 == 0, "writable by other principals")
        if stat.S_ISREG(m.st_mode):
            require(m.st_nlink == 1, "hardlinked file")
    return entries


def record_path(root, relative):
    # pip --target relocates installed console entry points to target/bin;
    # the wheel RECORD can retain its original ../../bin spelling.
    p = Path(relative)
    if len(p.parts) == 4 and p.parts[:3] == ("..", "..", "bin"):
        require(re.fullmatch(r"[A-Za-z0-9._-]+", p.name) is not None, "invalid console name")
        p = Path("bin") / p.name
    require(not p.is_absolute() and ".." not in p.parts, "unsafe RECORD path")
    target = root / p
    require(target.resolve(strict=True).is_relative_to(root), "RECORD path escaped root")
    require(target.is_file() and not target.is_symlink(), "RECORD file missing")
    return target


def verified_packages(root, expected, entries):
    names = set()
    checked = set()
    for dist in sorted(root.glob("*.dist-info")):
        require(dist.is_dir(), "invalid dist-info")
        name = dist.name.removesuffix(".dist-info").rsplit("-", 1)[0].lower()
        require(name in expected and name not in names, "unexpected distribution")
        names.add(name)
        with (dist / "RECORD").open(newline="") as stream:
            for row in csv.reader(stream):
                require(len(row) == 3, "invalid RECORD")
                rel, digest, size = row
                target = record_path(root, rel)
                if digest:
                    alg, encoded = digest.split("=", 1)
                    require(alg == "sha256", "unsupported RECORD digest")
                    actual = base64.urlsafe_b64encode(hashlib.sha256(target.read_bytes()).digest()).decode().rstrip("=")
                    require(actual == encoded, "package file changed")
                else:
                    require(target == dist / "RECORD" or target.suffix == ".pyc", "unhashed package file")
                if size:
                    require(target.stat().st_size == int(size), "package size mismatch")
                checked.add(target)
    require(names == expected, "incomplete distribution set")
    require({p for p in entries if p.is_file()} == checked, "unlisted temporary files")


def classify(root, name):
    require(Path(name).name == name and name not in ("", ".", ".."), "basename required")
    expected = next((v for pattern, v in PACKAGE_PATTERNS.items() if re.fullmatch(pattern, name)), None)
    empty = re.fullmatch(EMPTY_PATTERN, name) is not None
    require(expected is not None or empty, "not an allowed iRexPro temporary path")
    p = root / name
    entries = scan_tree(p)
    if expected is not None:
        verified_packages(p, expected, entries)
    else:
        require(all(item.is_dir() for item in entries), "packaging directory contains files")
    return p, entries, empty


def check_capacity_jobs():
    p = subprocess.run(
        ["/usr/local/sbin/lightworld-vps-capacity-check", "inspect"],
        capture_output=True, text=True, timeout=20, check=True,
    )
    status = json.loads(p.stdout)
    require(status.get("active_build_process_count") == 0, "active build or unknown build state")


def lock_file(path, stack):
    fd = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    stack.append(fd)
    m = os.fstat(fd)
    require(stat.S_ISREG(m.st_mode) and m.st_uid == os.geteuid() and m.st_nlink == 1,
            "unsafe lock")
    require(m.st_mode & 0o022 == 0, "writable lock")
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)


def inspect_candidate(name, apply=False):
    p, entries, empty = classify(TEMP, name)
    require(not is_mounted(p) and not references(p), "active or mounted candidate")
    # Refuse configured references as well as live process references.
    roots = ["/etc/systemd/system", "/etc/cron.d", "/etc/crontab",
             "/var/spool/cron", "/usr/local/sbin", "/root/.pm2/dump.pm2"]
    # Webuzo builds nginx under /usr/local/apps, rather than /etc/nginx.
    # Establish the actual compiled configuration path and also inspect
    # conventional configuration roots if present.
    nginx = subprocess.run(
        ["nginx", "-V"], capture_output=True, text=True, timeout=10, check=True,
    )
    compiled = re.search(r"(?:^|\s)--conf-path=([^\s]+)", nginx.stderr + nginx.stdout)
    require(compiled is not None, "nginx configuration path unproven")
    config = Path(compiled.group(1))
    require(config.is_absolute() and config.is_file(), "nginx configuration missing")
    roots.append(str(config.parent.resolve()))
    for optional in ("/etc/nginx", "/usr/local/webuzo/conf"):
        if Path(optional).is_dir():
            roots.append(optional)
    require(all(Path(root).exists() for root in roots), "configuration inventory incomplete")
    result = subprocess.run(
        ["grep", "-rlF", "--", str(p), *sorted(set(roots))],
        capture_output=True, text=True, timeout=30,
    )
    require(result.returncode == 1 and not result.stdout, "configuration reference or incomplete scan")
    total = sum(q.lstat().st_blocks * 512 for q in entries)
    if apply:
        check_capacity_jobs()
        p, fresh, empty = classify(TEMP, name)
        require(set(entries) == set(fresh), "candidate changed")
        require(not is_mounted(p) and not references(p), "late dependency")
        if empty:
            for q in sorted(fresh, key=lambda x: len(x.parts), reverse=True):
                q.rmdir()
        else:
            require(shutil.rmtree.avoids_symlink_attacks, "unsafe removal implementation")
            shutil.rmtree(p)
    return {"path": str(p), "status": "REMOVED" if apply else "ELIGIBLE",
            "allocatedBytes": total}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("candidate", nargs="+", help="explicit verified temporary basenames")
    parser.add_argument("--apply", action="store_true", help="remove only validated temporary caches")
    args = parser.parse_args()
    require(os.geteuid() == 0, "authorized root inventory required")
    os.umask(0o077)
    locks = []
    try:
        lock_file(LOCK, locks)
        require(RELEASE_ROOT.resolve(strict=True) == RELEASE_ROOT and RELEASE_ROOT.is_dir(),
                "hosted staging root unavailable")
        lock_file(RELEASE_ROOT / ".stage.lock", locks)
        check_capacity_jobs()
        results = []
        for name in sorted(set(args.candidate)):
            try:
                results.append(inspect_candidate(name, args.apply))
            except (ValueError, OSError, subprocess.SubprocessError) as exc:
                results.append({"candidate": name, "status": "RETAINED", "reason": str(exc)})
        print(json.dumps({"mode": "apply" if args.apply else "dry-run", "results": results}))
    finally:
        for fd in reversed(locks):
            os.close(fd)


if __name__ == "__main__":
    main()
