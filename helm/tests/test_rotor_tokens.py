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

    # Console and ingest read ROTOR_AUTH_KEY (the client key), rotor and profiles read ROTOR_RAW_AUTH_TOKENS (the list a server accepts). A changed value does
    # not change a pod spec, so an upgrade after ensure_secrets rewrote one left the pods that read it running with the old one. A checksum of the value, read
    # from the cluster by helm at upgrade time, is part of the pod template. There is one checksum for EACH credential, and each pod carries only the one it
    # reads: adding a second token to the server list (a rotation that keeps the client key valid) must not restart the console, which uses Recreate and would
    # take the UI offline (review of 7 Dec 2026).
    def test_each_pod_rolls_only_for_the_credential_it_reads(self):
        docs = render({})
        key, tokens = "jitsu.com/rotor-key-checksum", "jitsu.com/rotor-tokens-checksum"
        old = "jitsu.com/rotor-auth-checksum"
        annotations = lambda service: docs[("Deployment", service)]["spec"]["template"]["metadata"].get("annotations", {})
        for service in ("console", "ingest"):
            self.assertIn(key, annotations(service), service)
            self.assertNotIn(tokens, annotations(service), service)
        for service in ("rotor", "profiles"):
            self.assertIn(tokens, annotations(service), service)
            self.assertNotIn(key, annotations(service), service)
        for service in ("console", "ingest", "rotor", "profiles"):
            self.assertNotIn(old, annotations(service), service)
        for service in ("bulker", "syncctl"):
            if ("Deployment", service) in docs:
                self.assertFalse({key, tokens} & set(annotations(service)), service)


    # Rotor gives the hashed list (ROTOR_AUTH_TOKENS) precedence over the raw one, and reads both from the secret at start. A secret whose hashed list and
    # client key were changed while the raw list stayed the same rolled the console and left rotor and profiles with the old hashes, so the new key got a 401
    # (review of 15 Dec 2026). The checksum of what rotor and profiles read covers both lists. `helm template` has no cluster, so `lookup` returns nothing
    # offline and the checksum itself cannot be compared here: this reads the helper, and the render below shows it still renders.
    def test_the_rotor_tokens_checksum_covers_the_hashed_list_too(self):
        helpers = (CHART / "templates" / "_helpers.tpl").read_text()
        start = helpers.index('define "jitsu-dev.rotorTokensChecksum"')
        block = helpers[start : helpers.index("{{- end -}}", start)]
        self.assertIn("ROTOR_RAW_AUTH_TOKENS", block)
        self.assertIn("ROTOR_AUTH_TOKENS", block.replace("ROTOR_RAW_AUTH_TOKENS", ""))
        # the client key has its own checksum, on the pods that read it: it is not mixed into this one
        self.assertNotIn("ROTOR_AUTH_KEY", block)
        docs = render({})
        for service in ("rotor", "profiles"):
            template = docs[("Deployment", service)]["spec"]["template"]["metadata"]["annotations"]
            self.assertRegex(template["jitsu.com/rotor-tokens-checksum"], r"^[0-9a-f]{64}$", service)


if __name__ == "__main__":
    unittest.main()
