"""Offline chart contract test for the console's rate-limit address setting; never connects to a cluster.

Run: python3 -m unittest discover -s helm/tests -p test_console_auth_env.py -v (needs Helm on PATH and PyYAML).
"""
from pathlib import Path
import subprocess
import unittest

import yaml

CHART = Path(__file__).resolve().parents[1]


def render(values):
    result = subprocess.run(
        ["helm", "template", "test", str(CHART), "--namespace", "auth-env-test",
         "--set", "projectRoot=/tmp/jitsu", "-f", "-"],
        input=yaml.safe_dump(values), text=True, capture_output=True, check=False,
    )
    assert result.returncode == 0, result.stderr
    return [doc for doc in yaml.safe_load_all(result.stdout) if doc]


def console_env(values):
    for doc in render(values):
        if doc["kind"] == "Deployment" and doc["metadata"]["name"] == "console":
            env = doc["spec"]["template"]["spec"]["containers"][0]["env"]
            assert len(env) == len({item["name"] for item in env}), "duplicate env names"
            return {item["name"]: item.get("value") for item in env}
    raise AssertionError("no console Deployment rendered")


def workloads_with_setting(values):
    """Names of the workloads (any kind with a pod template) whose containers carry AUTH_TRUST_X_REAL_IP."""
    found = set()
    for doc in render(values):
        spec = (doc.get("spec") or {}).get("template", {}).get("spec") or {}
        for c in spec.get("containers", []) + spec.get("initContainers", []):
            if any(item["name"] == "AUTH_TRUST_X_REAL_IP" for item in c.get("env", [])):
                found.add(doc["metadata"]["name"])
    return found


class ConsoleAuthEnvTest(unittest.TestCase):
    # JITSU-295: the chart exposes the console through a LoadBalancer, with no proxy that overwrites X-Real-IP. The console's own
    # default is to trust that header (production sits behind an ingress that sets it), so on this chart a caller could pick the
    # address its login and MCP attempts are charged to. The chart starts the console charging the connection's address.
    def test_charges_the_connection_address_by_default(self):
        self.assertEqual(console_env({})["AUTH_TRUST_X_REAL_IP"], "false")

    def test_an_installation_behind_a_trusted_proxy_can_opt_in(self):
        env = console_env({"env": {"console": {"AUTH_TRUST_X_REAL_IP": "true"}}})
        self.assertEqual(env["AUTH_TRUST_X_REAL_IP"], "true")

    # The chart's default must lose to both places an operator can set it: env.common (every service) and env.console. A default
    # in the per-service block outranks env.common, so an operator who had trusted the header there would be switched off.
    def test_an_explicit_common_setting_still_wins(self):
        env = console_env({"env": {"common": {"AUTH_TRUST_X_REAL_IP": "true"}}})
        self.assertEqual(env["AUTH_TRUST_X_REAL_IP"], "true")

    def test_the_console_setting_wins_over_the_common_one(self):
        env = console_env({"env": {"common": {"AUTH_TRUST_X_REAL_IP": "true"}, "console": {"AUTH_TRUST_X_REAL_IP": "false"}}})
        self.assertEqual(env["AUTH_TRUST_X_REAL_IP"], "false")

    # Only the console reads the setting. A chart default on the other workloads would change their pod templates, so an upgrade
    # would restart bulker, ingest, rotor and the rest for nothing (and drop syncctl's open port-forwards).
    def test_the_default_reaches_only_the_console(self):
        self.assertEqual(workloads_with_setting({}), {"console"})

    # An operator who sets it in env.common has asked for it everywhere; that is their choice and is passed through.
    def test_an_operators_common_setting_is_passed_through_unchanged(self):
        found = workloads_with_setting({"env": {"common": {"AUTH_TRUST_X_REAL_IP": "true"}}})
        self.assertIn("console", found)
        self.assertGreater(len(found), 1)


if __name__ == "__main__":
    unittest.main()
