"""Render an inert PM2 supervision proposal for an extracted runtime.

No PM2 calls, no deployment, no reading secret values, no trading settings.
The output is deliberately not an executable PM2 ecosystem file.
"""
import argparse
import ipaddress
import json
import re
from pathlib import Path

STATUS = "CANDIDATE_ONLY_NOT_DEPLOYABLE"
SERVICES = {
    "api": ("api", "dist/main.js", 3010),
    "web": ("web/apps/web", "server.js", 3005),
    "admin": ("admin/apps/admin", "server.js", 3006),
    "ai": ("ai", "app/main.py", 8011),
}


def validate_bind_host(host):
    """Accept a bare IP, localhost or qualified DNS name; never a URL.

    A reviewed host is not proof of DNS or reverse proxy compatibility.
    Do not silently trim, split, resolve or replace malformed input.
    """
    if not isinstance(host, str) or not host or host != host.strip() or len(host) > 253:
        raise ValueError("bare bind hostname or IP required")
    try:
        ipaddress.ip_address(host)
        return host
    except ValueError:
        pass
    if host == "localhost":
        return host
    labels = host.split(".")
    if len(labels) < 2 or any(not re.fullmatch(r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?", label) for label in labels) or all(label.isdigit() for label in labels):
        raise ValueError("bare bind hostname or IP required")
    return host


def render(root, sha, *, api_host="127.0.0.1", web_host="127.0.0.1", admin_host="127.0.0.1"):
    bind_hosts = {name: validate_bind_host(host) for name, host in
                  (("api", api_host), ("web", web_host), ("admin", admin_host))}
    root = Path(root)
    if not re.fullmatch(r"[0-9a-f]{40}", sha):
        raise ValueError("full candidate revision required")
    if root.is_symlink() or not root.is_dir() or root.resolve() != root:
        raise ValueError("canonical candidate directory required")
    for name, expected in (("SOURCE_SHA", sha), ("STATUS", STATUS)):
        marker = root / name
        if marker.is_symlink() or not marker.is_file() or marker.read_text().strip() != expected:
            raise ValueError("candidate marker mismatch")
    apps = []
    for name, (relative, entrypoint, port) in SERVICES.items():
        cwd = root / relative
        entry = cwd / entrypoint
        if not cwd.is_dir() or cwd.resolve() != cwd or not entry.is_file() or not entry.resolve().is_relative_to(cwd):
            raise ValueError("missing or escaping service entrypoint")
        service = {
            "name": "irexpro-" + name + "-staging",
            "cwd": str(cwd),
            "script": str(entry),
            "interpreter": "/usr/bin/node",
            "exec_mode": "fork",
            "instances": 1,
            "autorestart": True,
            "max_restarts": 10,
            "restart_delay": 3000,
            "kill_timeout": 5000,
            "env": {"NODE_ENV": "production"},
        }
        if name == "api":
            service["env"]["APP_PORT"] = str(port)
            service["env"]["APP_HOST"] = bind_hosts[name]
        elif name in {"web", "admin"}:
            service["env"].update({"HOSTNAME": bind_hosts[name], "PORT": str(port)})
        else:
            deps = cwd / "deps"
            if not deps.is_dir() or deps.resolve() != deps:
                raise ValueError("missing or escaping Python dependencies")
            service.update({
                "script": "/usr/bin/python3.11",
                "interpreter": "none",
                "args": ["-S", "-m", "uvicorn", "app.main:app",
                         "--host", "127.0.0.1", "--port", str(port), "--workers", "1"],
                "env": {"PYTHONPATH": str(deps), "PYTHONNOUSERSITE": "1",
                        "PYTHONDONTWRITEBYTECODE": "1"},
            })
        apps.append(service)
    return {
        "sourceSha": sha,
        "status": "REVIEW_REQUIRED_NOT_DEPLOYABLE",
        "proposedEcosystem": {"apps": apps},
        "requiredOperatorChecks": [
            "Authenticate exact release and independently approve it",
            "Reconcile effective existing PM2 environment overrides and startup flags",
            "Provision private API and AI dotenv files at required working directories",
            "Confirm service identity, ownership, logs, model assets and backend connectivity",
            "Preserve existing execution authority and risk settings without defaults",
            "Confirm monitoring worker placement, shared maintenance lock and quiescence",
            "Verify reverse proxy compatibility, previous runtime and rollback procedure",
        ],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--release", type=Path, required=True)
    parser.add_argument("--sha", required=True)
    for name in ("api", "web", "admin"):
        parser.add_argument("--" + name + "-host", default="127.0.0.1",
                            help="Independently reviewed bare bind host (not URL)")
    args = parser.parse_args()
    print(json.dumps(render(args.release, args.sha, api_host=args.api_host,
                            web_host=args.web_host, admin_host=args.admin_host), indent=2))


if __name__ == "__main__":
    main()
