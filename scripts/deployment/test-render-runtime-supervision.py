import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location("proposal", Path(__file__).with_name("render-runtime-supervision.py"))
proposal = importlib.util.module_from_spec(spec)
spec.loader.exec_module(proposal)


class SupervisionProposalTests(unittest.TestCase):
    sha = "a" * 40

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        (self.root / "SOURCE_SHA").write_text(self.sha + "\n")
        (self.root / "STATUS").write_text(proposal.STATUS + "\n")
        for cwd, entry, port in proposal.SERVICES.values():
            target = self.root / cwd / entry
            target.parent.mkdir(parents=True)
            target.write_text("synthetic fixture")
        (self.root / "ai/deps").mkdir()

    def render(self):
        return proposal.render(self.root, self.sha)

    def test_inert_exact_four_services(self):
        result = self.render()
        self.assertNotIn("apps", result)
        self.assertEqual(result["status"], "REVIEW_REQUIRED_NOT_DEPLOYABLE")
        apps = result["proposedEcosystem"]["apps"]
        self.assertEqual(len(apps), 4)
        self.assertTrue(all(x["instances"] == 1 and x["exec_mode"] == "fork" for x in apps))
        self.assertEqual([x["name"] for x in apps], ["irexpro-api-staging", "irexpro-web-staging", "irexpro-admin-staging", "irexpro-ai-staging"])

    def test_no_build_or_source_checkout_launch(self):
        apps = self.render()["proposedEcosystem"]["apps"]
        self.assertEqual(apps[0]["script"], str(self.root / "api/dist/main.js"))
        self.assertEqual(apps[1]["script"], str(self.root / "web/apps/web/server.js"))
        self.assertEqual(apps[2]["script"], str(self.root / "admin/apps/admin/server.js"))
        self.assertEqual(apps[3]["script"], "/usr/bin/python3.11")
        self.assertEqual(apps[3]["args"][:4], ["-S", "-m", "uvicorn", "app.main:app"])
        self.assertNotRegex(json.dumps(apps), r"pnpm|\.venv|node_modules/next")

    def test_loopback_ports(self):
        api, web, admin, ai = self.render()["proposedEcosystem"]["apps"]
        self.assertEqual(api["env"]["APP_PORT"], "3010")
        self.assertEqual(web["env"]["PORT"], "3005")
        self.assertEqual(admin["env"]["PORT"], "3006")
        self.assertIn("8011", ai["args"])
        self.assertIn("127.0.0.1", ai["args"])

    def test_explicit_bare_bind_hosts_remain_inert(self):
        result = proposal.render(self.root, self.sha, api_host="0.0.0.0",
                                 web_host="vps.example.com", admin_host="192.0.2.10")
        self.assertEqual(result["status"], "REVIEW_REQUIRED_NOT_DEPLOYABLE")
        api, web, admin, ai = result["proposedEcosystem"]["apps"]
        self.assertEqual(api["env"]["APP_HOST"], "0.0.0.0")
        self.assertEqual(web["env"]["HOSTNAME"], "vps.example.com")
        self.assertEqual(admin["env"]["HOSTNAME"], "192.0.2.10")
        self.assertIn("127.0.0.1", ai["args"])

    def test_reject_url_scheme_port_and_invalid_names(self):
        for host in ("https", "http", "https://vps.example.com", "vps.example.com:3005",
                     " vps.example.com", "vps.example.com/", "bad..example.com",
                     "user@vps.example.com", "999.999.999.999", ""):
            for key in ("api_host", "web_host", "admin_host"):
                with self.subTest(host=host, key=key):
                    with self.assertRaisesRegex(ValueError, "bare bind"):
                        proposal.render(self.root, self.sha, **{key: host})

    def test_no_secret_values_or_trading_overrides(self):
        (self.root / "api/.env").write_text("PRIVATE_SYNTHETIC_SENTINEL=fixture")
        out = json.dumps(self.render()["proposedEcosystem"])
        self.assertNotIn("PRIVATE_SYNTHETIC_SENTINEL", out)
        self.assertNotRegex(out, r"AI_SIGNAL_MODE|BROKER_ENCRYPTION_KEY|IREXPRO_ALLOW_LIVE")

    def test_refuse_missing_entrypoint(self):
        (self.root / "api/dist/main.js").unlink()
        with self.assertRaisesRegex(ValueError, "entrypoint"):
            self.render()

    def test_refuse_wrong_revision(self):
        with self.assertRaisesRegex(ValueError, "marker"):
            proposal.render(self.root, "b" * 40)

    def test_refuse_symlinked_dependencies(self):
        (self.root / "ai/deps").rmdir()
        (self.root / "ai/deps").symlink_to(self.root / "api")
        with self.assertRaisesRegex(ValueError, "dependencies"):
            self.render()

    def test_refuse_approved_status_as_candidate(self):
        (self.root / "STATUS").write_text("APPROVED")
        with self.assertRaisesRegex(ValueError, "marker"):
            self.render()


if __name__ == "__main__":
    unittest.main()
