"""Offline chart contract test for the console's rate-limit address setting; never connects to a cluster.

Run: python3 -m unittest discover -s helm/tests -p test_console_auth_env.py -v (needs Helm on PATH and PyYAML).
"""
from pathlib import Path
import subprocess
import unittest

import yaml

CHART = Path(__file__).resolve().parents[1]


def console_env(values):
    result = subprocess.run(
        ["helm", "template", "test", str(CHART), "--namespace", "auth-env-test",
         "--set", "projectRoot=/tmp/jitsu", "-f", "-"],
        input=yaml.safe_dump(values), text=True, capture_output=True, check=False,
    )
    assert result.returncode == 0, result.stderr
    for doc in yaml.safe_load_all(result.stdout):
        if doc and doc["kind"] == "Deployment" and doc["metadata"]["name"] == "console":
            env = doc["spec"]["template"]["spec"]["containers"][0]["env"]
            assert len(env) == len({item["name"] for item in env}), "duplicate env names"
            return {item["name"]: item.get("value") for item in env}
    raise AssertionError("no console Deployment rendered")


class ConsoleAuthEnvTest(unittest.TestCase):
    # JITSU-295: the chart exposes the console through a LoadBalancer, with no proxy that overwrites X-Real-IP. The console's own
    # default is to trust that header (production sits behind an ingress that sets it), so on this chart a caller could pick the
    # address its login and MCP attempts are charged to. The chart starts the console charging the connection's address.
    def test_charges_the_connection_address_by_default(self):
        self.assertEqual(console_env({})["AUTH_TRUST_X_REAL_IP"], "false")

    def test_an_installation_behind_a_trusted_proxy_can_opt_in(self):
        env = console_env({"env": {"console": {"AUTH_TRUST_X_REAL_IP": "true"}}})
        self.assertEqual(env["AUTH_TRUST_X_REAL_IP"], "true")


if __name__ == "__main__":
    unittest.main()
