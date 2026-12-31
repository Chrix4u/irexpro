#!/usr/bin/env python3
"""Render, never install, the exact reviewed Webuzo iRexPro API upstream change.

Preserve the existing TLS, TradingView restrictions, web/admin locations and
forwarded headers. The protected operator must independently verify new API
and authenticated realtime readiness, review the rendered diff, run nginx -t,
reload, verify public routes and drain old ingress without stopping its owners.
"""
import argparse
import hashlib
import os
import re
from pathlib import Path

LOCATIONS = {
    '= /api/v1/ai/external/tradingview',
    '^~ /api/v1/',
    '^~ /socket.io/',
}
LOCATION_LINE = re.compile(rb'^\s*location\s+([^{}\r\n]+?)\s*\{')
DIRECTIVE_LINE = re.compile(rb'^(\s*proxy_pass\s+http://127\.0\.0\.1:)([0-9]+)(;\s*)(?:\r?\n)?$')

def render(current, expected_sha256, old_port, new_port, expected_count, socket_only=False):
    if not isinstance(current, bytes) or not current or len(current) > 262144:
        raise ValueError('Invalid proxy configuration')
    if not re.fullmatch(r'[0-9a-f]{64}', expected_sha256) or hashlib.sha256(current).hexdigest() != expected_sha256:
        raise ValueError('Exact approved proxy digest mismatch')
    if (type(old_port) is not int or type(new_port) is not int or
            not 1024 <= old_port <= 65535 or not 1024 <= new_port <= 65535 or
            (old_port == new_port and not socket_only) or expected_count not in (2, 3) or
            (socket_only and (old_port != new_port or expected_count != 2))):
        raise ValueError('Invalid reviewed loopback port/count')
    old = b'http://127.0.0.1:' + str(old_port).encode() + b';'
    new = b'http://127.0.0.1:' + str(new_port).encode() + b';'
    if current.count(old) != expected_count or (not socket_only and new in current):
        raise ValueError('Unexpected previous/candidate proxy references')
    locations, replaced, output = set(), set(), []
    active = None
    for line in current.splitlines(keepends=True):
        location = LOCATION_LINE.match(line)
        if location:
            active = b' '.join(location[1].split()).decode('ascii')
            if active in locations:
                raise ValueError('Duplicate location')
            locations.add(active)
            if '/socket.io' in active and active != '^~ /socket.io/':
                raise ValueError('Unreviewed socket location')
        if old in line:
            match = DIRECTIVE_LINE.match(line)
            if not match or active not in LOCATIONS or active in replaced:
                raise ValueError('Unexpected route for old port')
            replaced.add(active)
            line = line.replace(old, new, 1)
        output.append(line)
    required = {'= /api/v1/ai/external/tradingview', '^~ /api/v1/'}
    if not required.issubset(replaced) or len(replaced) != expected_count:
        raise ValueError('Reviewed API routes unavailable')
    if '^~ /socket.io/' in locations:
        if socket_only:
            raise ValueError('Socket-only initialization already present')
        if '^~ /socket.io/' not in replaced:
            raise ValueError('Socket route does not bind old API')
    else:
        if expected_count != 2:
            raise ValueError('Unexpected socket transition')
        output.append(b'\n# Managed realtime transport: no caller-supplied trusted client IP.\n'
            b'location ^~ /socket.io/ {\n'
            b'    proxy_pass ' + new + b'\n'
            b'    proxy_http_version 1.1;\n'
            b'    proxy_set_header Host $host;\n'
            b'    proxy_set_header X-Real-IP $remote_addr;\n'
            b'    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;\n'
            b'    proxy_set_header X-Forwarded-Proto $scheme;\n'
            b'    proxy_set_header X-Irexpro-Verified-Client-IP "";\n'
            b'    proxy_set_header Upgrade $http_upgrade;\n'
            b'    proxy_set_header Connection "upgrade";\n'
            b'    proxy_read_timeout 300s;\n'
            b'    proxy_send_timeout 300s;\n'
            b'    proxy_next_upstream off;\n'
            b'}\n')
    return b''.join(output)

def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('--source',type=Path,required=True)
    p.add_argument('--expected-sha256',required=True)
    p.add_argument('--old-port',type=int,required=True)
    p.add_argument('--new-port',type=int,required=True)
    p.add_argument('--expected-count',type=int,required=True)
    p.add_argument('--output',type=Path,required=True)
    p.add_argument('--socket-only',action='store_true',help='Initial same-port installation, add only explicit socket transport')
    a=p.parse_args()
    if a.source.is_symlink() or not a.source.is_file() or a.source.resolve()!=a.source:
        raise ValueError('Canonical source required')
    output=render(a.source.read_bytes(),a.expected_sha256,a.old_port,a.new_port,a.expected_count,a.socket_only)
    # O_EXCL: never overwrite active configuration or a previous proposal.
    fd=os.open(a.output,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
    with os.fdopen(fd,'wb') as f:
        f.write(output);f.flush();os.fsync(f.fileno())
    print('REVIEW_ONLY_NOT_INSTALLED',hashlib.sha256(output).hexdigest())

if __name__=='__main__':
    main()
