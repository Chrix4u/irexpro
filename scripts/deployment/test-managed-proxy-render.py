import hashlib
import unittest

import importlib.util
from pathlib import Path
spec = importlib.util.spec_from_file_location("managed_proxy_render", Path(__file__).with_name("managed-proxy-render.py"))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
render = module.render

CURRENT = b'''location = /api/v1/ai/external/tradingview {
    allow 127.0.0.1;
    proxy_pass http://127.0.0.1:3010;
    proxy_set_header X-Irexpro-Verified-Client-IP $http_cf_connecting_ip;
}
location ^~ /api/v1/ {
    proxy_pass http://127.0.0.1:3010;
    proxy_set_header X-Irexpro-Verified-Client-IP "";
}
location / {
    proxy_pass http://127.0.0.1:3005;
}
'''

class ManagedProxyRender(unittest.TestCase):
    def test_exact_api_only_change_and_explicit_socket_transport(self):
        proposed=render(CURRENT,hashlib.sha256(CURRENT).hexdigest(),3010,3011,2)
        self.assertEqual(proposed.count(b'proxy_pass http://127.0.0.1:3011;'),3)
        self.assertIn(b'proxy_pass http://127.0.0.1:3005;',proposed)
        self.assertIn(b'allow 127.0.0.1;',proposed)
        self.assertIn(b'proxy_set_header X-Irexpro-Verified-Client-IP $http_cf_connecting_ip;',proposed)
        self.assertIn(b'location ^~ /socket.io/',proposed)
        self.assertIn(b'proxy_next_upstream off;',proposed)

    def test_existing_socket_route_uses_exact_expected_port_without_duplicate(self):
        first=render(CURRENT,hashlib.sha256(CURRENT).hexdigest(),3010,3011,2)
        again=render(first,hashlib.sha256(first).hexdigest(),3011,3012,3)
        self.assertEqual(again.count(b'location ^~ /socket.io/'),1)
        self.assertEqual(again.count(b'proxy_pass http://127.0.0.1:3012;'),3)

    def test_initial_same_port_adds_socket_without_changing_existing_bytes(self):
        proposed=render(CURRENT,hashlib.sha256(CURRENT).hexdigest(),3010,3010,2,True)
        self.assertTrue(proposed.startswith(CURRENT))
        self.assertEqual(proposed.count(b'proxy_pass http://127.0.0.1:3010;'),3)
        with self.assertRaises(ValueError):
            render(proposed,hashlib.sha256(proposed).hexdigest(),3010,3010,3,True)

    def test_refuses_hash_mismatch_port_count_alias_or_wrong_routes(self):
        digest=hashlib.sha256(CURRENT).hexdigest()
        for old,new,count in [(3010,3010,2),(3010,80,2),(3010,3011,3),(3012,3011,2)]:
            with self.assertRaises(ValueError): render(CURRENT,digest,old,new,count)
        with self.assertRaises(ValueError): render(CURRENT,'a'*64,3010,3011,2)
        bad=CURRENT.replace(b'location / {',b'location /socket.io/ {')
        with self.assertRaises(ValueError): render(bad,hashlib.sha256(bad).hexdigest(),3010,3011,2)

if __name__=='__main__':
    unittest.main()
