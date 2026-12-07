"""Offline chart contract test: rotor and profiles read their token from the secret with a secretKeyRef.

Requires Helm on PATH and PyYAML. Never connects to a cluster.
"""
from pathlib import Path
import subprocess
import unittest

import yaml

CHART = Path(__file__).resolve().parents[1]


def render(values):
    result = subprocess.run(
        ["helm", "template", "test", str(CHART), "--namespace", "tokens-test", "--set", "projectRoot=/tmp/jitsu", "-f", "-"],
        input=yaml.safe_dump(values), text=True, capture_output=True, check=False,
    )
    assert result.returncode == 0, result.stderr
    return {(doc["kind"], doc["metadata"]["name"]): doc for doc in yaml.safe_load_all(result.stdout) if doc}


def container_env(docs, name):
    containers = docs[("Deployment", name)]["spec"]["template"]["spec"]["containers"]
    return containers[0]["env"]


# A chart that only reads the secret through envFrom leaves the pod spec the same when a token is added to the secret, so a helm upgrade does not roll
# the pods and a direct upgrade of an install made before the token existed leaves rotor and profiles exiting at start. A secretKeyRef puts the
# token in the pod spec: the upgrade rolls them, and a secret without the key says so in the pod's events.
class RotorTokenWiringTest(unittest.TestCase):
    def entries(self, docs, service, name="ROTOR_RAW_AUTH_TOKENS"):
        return [item for item in container_env(docs, service) if item["name"] == name]

    def test_rotor_and_profiles_read_the_token_from_the_secret(self):
        docs = render({})
        for service in ("rotor", "profiles"):
            with self.subTest(service=service):
                self.assertEqual(
                    self.entries(docs, service),
                    [{"name": "ROTOR_RAW_AUTH_TOKENS",
                      "valueFrom": {"secretKeyRef": {"name": "jitsu-secrets", "key": "ROTOR_RAW_AUTH_TOKENS", "optional": True}}}],
                )

    def test_an_explicit_value_is_the_only_entry_of_its_name(self):
        for scope in ("common", "rotor", "profiles"):
            with self.subTest(scope=scope):
                docs = render({"env": {scope: {"ROTOR_RAW_AUTH_TOKENS": "from-values"}}})
                for service in ("rotor", "profiles"):
                    if scope in ("common", service):
                        self.assertEqual(self.entries(docs, service), [{"name": "ROTOR_RAW_AUTH_TOKENS", "value": "from-values"}])
                    else:
                        self.assertEqual(len(self.entries(docs, service)), 1)
                        self.assertIn("valueFrom", self.entries(docs, service)[0])

    def test_no_name_is_listed_twice(self):
        docs = render({})
        for service in ("rotor", "profiles"):
            names = [item["name"] for item in container_env(docs, service)]
            self.assertEqual(len(names), len(set(names)), service)

    def test_other_services_do_not_get_the_rotor_token(self):
        docs = render({})
        for service in ("ingest", "bulker", "console"):
            if ("Deployment", service) in docs:
                self.assertEqual(self.entries(docs, service), [], service)

    # Console and ingest read ROTOR_AUTH_KEY, rotor and profiles read ROTOR_RAW_AUTH_TOKENS, all through the secret. A changed value does not change a pod
    # spec, so an upgrade after ensure_secrets rewrote the key left them running with the old one (401 until a restart). A checksum of the two values, read
    # from the cluster by helm at upgrade time, is part of the pod template: the upgrade rolls exactly the pods that read what changed, and a rerun after a
    # failure rolls them too.
    def test_the_pods_that_read_the_rotor_credentials_roll_when_they_change(self):
        docs = render({})
        annotation = "jitsu.com/rotor-auth-checksum"
        values = set()
        for service in ("console", "ingest", "rotor", "profiles"):
            template = docs[("Deployment", service)]["spec"]["template"]
            self.assertIn(annotation, template["metadata"].get("annotations", {}), service)
            values.add(template["metadata"]["annotations"][annotation])
        self.assertEqual(len(values), 1, "one checksum for all of them")
        for service in ("bulker", "syncctl"):
            if ("Deployment", service) in docs:
                self.assertNotIn(annotation, docs[("Deployment", service)]["spec"]["template"]["metadata"].get("annotations", {}), service)


if __name__ == "__main__":
    unittest.main()
