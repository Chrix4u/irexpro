#!/usr/bin/env bash
# Disposable isolated network namespace only. Never modifies host firewall.
set -Eeuo pipefail
test "$#" -eq 0
if [[ "${IREXPRO_ISOLATED_REHEARSAL:-}" != "true" ]]; then
  exec unshare --net env IREXPRO_ISOLATED_REHEARSAL=true bash "$0"
fi
# Reject invocation in the host namespace, even with the marker set.
test "$(readlink /proc/self/ns/net)" != "$(readlink /proc/1/ns/net)"
test "$(ip -o link show | wc -l)" -eq 1
test -z "$(ip route show default)"
ip link set lo up
pid=''
cleanup() { if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi; }
trap cleanup EXIT
python3 -u - <<'PY' >/dev/null 2>&1 &
import threading
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200); self.end_headers(); self.wfile.write(b"fixture")
servers = [ThreadingHTTPServer(("127.0.0.1",p),Handler) for p in (3010,3005,3006,8011,19100)]
for server in servers:
    threading.Thread(target=server.serve_forever,daemon=True).start()
threading.Event().wait()
PY
pid=$!
ready=false
for _ in $(seq 1 20); do
  if curl -fsS --max-time 1 http://127.0.0.1:3010/ >/dev/null; then ready=true; break; fi
  sleep 1
done
test "$ready" = true
for port in 3005 3006 3010 8011 19100; do curl -fsS --max-time 2 "http://127.0.0.1:$port/" >/dev/null; done
# Separate named table; block existing AND new inbound traffic to app ports.
# The hook applies even to localhost requests from the proxy.
nft -f - <<'NFT'
table inet irexpro_maintenance_fixture {
  chain admission {
    type filter hook input priority -150; policy accept;
    tcp dport { 3005, 3006, 3010, 8011 } reject with tcp reset
  }
}
NFT
for port in 3005 3006 3010 8011; do
  if curl -fsS --max-time 2 "http://127.0.0.1:$port/" >/dev/null 2>&1; then
    echo 'Maintenance ingress isolation failed' >&2; exit 1
  fi
done
curl -fsS --max-time 2 http://127.0.0.1:19100/ >/dev/null
# This table exists exclusively in the disposable namespace.
nft delete table inet irexpro_maintenance_fixture
for port in 3005 3006 3010 8011 19100; do curl -fsS --max-time 2 "http://127.0.0.1:$port/" >/dev/null; done
echo 'ISOLATED_INGRESS_BLOCK_AND_RECOVERY PASS (synthetic only)'
