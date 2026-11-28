"""Isolated reference implementation for release-pointer switching.

This is deliberately not a production installer. Only synthetic fixture roots
are supported. Real deployment requires independently authenticated release
provenance, a shared maintenance lock, runtime quiescence, service orchestration,
and compatible database/model/configuration evidence.
"""
import fcntl
import os
import re
from pathlib import Path
from typing import Callable


class SwitchRefused(RuntimeError):
    pass


def _release(root: Path, sha: str) -> Path:
    if not re.fullmatch(r"[0-9a-f]{40}", sha):
        raise SwitchRefused("invalid release identity")
    path = root / "releases" / sha
    if path.is_symlink() or not path.is_dir() or path.resolve() != path:
        raise SwitchRefused("invalid release directory")
    marker = path / "SOURCE_SHA"
    if marker.is_symlink() or not marker.is_file() or marker.read_text().strip() != sha:
        raise SwitchRefused("release marker mismatch")
    return path


def _current(root: Path) -> Path:
    pointer = root / "current"
    if not pointer.is_symlink():
        raise SwitchRefused("current pointer unavailable")
    target = pointer.resolve(strict=True)
    if target != _release(root, target.name):
        raise SwitchRefused("unexpected current pointer")
    return target


def _swap(root: Path, target: Path) -> None:
    pending = root / ".candidate-pointer"
    if pending.exists() or pending.is_symlink():
        raise SwitchRefused("interrupted switch requires review")
    pending.symlink_to(target.relative_to(root), target_is_directory=True)
    os.replace(pending, root / "current")


def rehearse(root: Path, expected_sha: str, candidate_sha: str,
             compatibility: Callable[[Path, Path], bool],
             health: Callable[[Path], bool]) -> str:
    """Exercise pointer switch and verified recovery inside a disposable fixture.

    A failed candidate health check restores the previous pointer only when
    the supplied compatibility predicate permits it. The caller must not
    interpret either return value as production release certification.
    """
    root = root.resolve(strict=True)
    # No caller-selected production root; fixture marker is deliberately
    # necessary but not sufficient authorization for any real installation.
    marker = root / "SYNTHETIC_REHEARSAL_ONLY"
    if not marker.is_file() or marker.is_symlink() or marker.read_text() != "synthetic fixture\n":
        raise SwitchRefused("fixture root required")
    lock = root / ".switch.lock"
    fd = os.open(lock, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "r+") as handle:
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise SwitchRefused("switch already in progress") from error
        previous = _current(root)
        if previous.name != expected_sha:
            raise SwitchRefused("current revision changed")
        candidate = _release(root, candidate_sha)
        if previous == candidate:
            raise SwitchRefused("candidate equals current release")
        if not compatibility(previous, candidate):
            raise SwitchRefused("forward compatibility not established")
        if not compatibility(candidate, previous):
            raise SwitchRefused("rollback compatibility not established")
        if not health(previous):
            raise SwitchRefused("previous runtime health not established")
        _swap(root, candidate)
        try:
            candidate_healthy = health(candidate)
        except Exception:
            candidate_healthy = False
        if candidate_healthy:
            if _current(root) != candidate:
                raise SwitchRefused("candidate pointer changed unexpectedly")
            return "SYNTHETIC_SWITCH_VERIFIED"
        if _current(root) != candidate:
            raise SwitchRefused("candidate pointer changed; manual recovery required")
        if not compatibility(candidate, previous):
            raise SwitchRefused("rollback now incompatible; manual recovery required")
        _swap(root, previous)
        try:
            rollback_healthy = health(previous)
        except Exception:
            rollback_healthy = False
        if _current(root) != previous or not rollback_healthy:
            raise SwitchRefused("rollback health unverified; manual recovery required")
        return "SYNTHETIC_ROLLBACK_VERIFIED"
