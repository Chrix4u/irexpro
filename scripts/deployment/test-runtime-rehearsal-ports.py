"""Guard isolated startup listeners against outbound ephemeral port collisions."""
from pathlib import Path
import re
import subprocess
import unittest

SOURCE = Path(__file__).with_name("rehearse-packaged-schema.sh")


class RehearsalPorts(unittest.TestCase):
    def test_listener_ports_below_default_ephemeral_range_and_consistent(self):
        source = SOURCE.read_text()
        self.assertNotRegex(source, r"\b3905[1-4]\b")
        self.assertIn("-e APP_PORT=19054", source)
        self.assertIn("--port 19053", source)
        self.assertIn("start_frontend web 19051", source)
        self.assertIn("start_frontend admin 19052", source)
        for port in (19051, 19052, 19053, 19054):
            self.assertLess(port, 32768)
            self.assertIn("127.0.0.1:" + str(port), source)
        self.assertIn("/proc/sys/net/ipv4/ip_local_port_range", source)
        self.assertIn("exec \"$@\"", source)
        subprocess.run(["bash", "-n", str(SOURCE)], check=True)

    def test_guard_refuses_any_overlapping_ephemeral_range(self):
        source = SOURCE.read_text()
        guard = re.search(r"for port in 19051 19052 19053 19054; do\n.*?\n    done",
                          source, re.S)
        self.assertIsNotNone(guard)
        for low, high, code in ((32768, 60999, 0), (19052, 19052, 1),
                                (1024, 65535, 1), (1, 19050, 0)):
            result = subprocess.run(["bash", "-ec",
                                     f"low={low}; high={high}\n" + guard.group()],
                                    capture_output=True, text=True)
            self.assertEqual(result.returncode, code)


if __name__ == "__main__":
    unittest.main()
