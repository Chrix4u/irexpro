"""Read-only target ABI gate, not a production execution or rollback test."""
import json
from pathlib import Path
import platform
import re
import subprocess


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def exact_line(text, regex, label):
    matches = re.findall(regex, text, re.MULTILINE)
    require(len(matches) == 1, "missing or ambiguous " + label + " evidence")
    return matches[0]


def expected_abi(source):
    source = Path(source)
    node = (source / "node/TARGET_ABI_SMOKE").read_text()
    ai = (source / "ai/TARGET_ABI_SMOKE").read_text()
    build = (source / "node/BUILD_ABI").read_text()
    node_version = exact_line(node, r"^(v22\.[0-9]+\.[0-9]+)$", "Node")
    build_version = exact_line(build, r"^(v22\.[0-9]+\.[0-9]+)$", "build Node")
    require(node_version == build_version, "build and target Node versions differ")
    require("x86_64" in build.splitlines(), "unexpected build architecture")
    require("glibc 2.34" in node.splitlines(), "unexpected target glibc")
    python_version = exact_line(ai, r"^(Python 3\.11\.[0-9]+)$", "Python")
    require("Native imports PASS" in ai.splitlines() and "Offline AI health PASS" in ai.splitlines(),
            "AI ABI smoke evidence incomplete")
    return {"os": "almalinux", "osMajor": "9", "machine": "x86_64",
            "glibc": "glibc 2.34", "node": node_version, "python": python_version,
            "libgomp": True}


def run(*args):
    return subprocess.check_output(args, stderr=subprocess.DEVNULL,
                                   timeout=15, text=True).strip()


def read_host():
    release = platform.freedesktop_os_release()
    # Use the actual production launch interpreters, not the calling shell PATH.
    python = "/usr/bin/python3.11"
    node = "/usr/bin/node"
    return {"os": release.get("ID"), "osMajor": release.get("VERSION_ID", "").split(".")[0],
            "machine": platform.machine(), "glibc": run("/usr/bin/getconf", "GNU_LIBC_VERSION"),
            "node": run(node, "--version"), "python": run(python, "--version"),
            "libgomp": run(python, "-I", "-S", "-c",
                           "import ctypes; ctypes.CDLL('libgomp.so.1'); print('PASS')") == "PASS"}


def verify(source):
    expected = expected_abi(source)
    actual = read_host()
    differing = [k for k in expected if actual.get(k) != expected[k]]
    require(not differing, "target ABI mismatch: " + ", ".join(differing))
    return {"status": "TARGET_ABI_PREFLIGHT_PASS_NOT_RUNTIME_CERTIFICATION", **actual}


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--delivery", type=Path, required=True)
    args = parser.parse_args()
    try:
        print(json.dumps(verify(args.delivery), sort_keys=True))
    except (ValueError, OSError, subprocess.SubprocessError):
        raise SystemExit("Target ABI preflight refused; inspect local compatibility")
