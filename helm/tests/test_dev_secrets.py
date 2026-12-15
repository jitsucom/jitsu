"""Offline tests of ensure_secrets in dev-deploy.sh with a stub kubectl; never accesses a cluster."""
import base64
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import unittest


SCRIPT = Path(__file__).resolve().parents[1] / "dev-deploy.sh"
# A stub kubectl that keeps the secret as files and the deployments as a list, and records every call.
STUB = r'''#!/usr/bin/env python3
import base64
import json
import os
from pathlib import Path
import sys

root = Path(os.environ["SECRETS_TEST_ROOT"])
name = Path(sys.argv[0]).name
args = sys.argv[1:]
secret = root / "secret"
notes = root / "annotations"

def record():
    with (root / "calls").open("a") as out:
        out.write(json.dumps([name] + args) + "\n")

record()
if name == "minikube":
    print("Running")
    sys.exit(0)
if args[:2] == ["config", "current-context"]:
    print("minikube")
    sys.exit(0)
if args[:2] == ["get", "namespace"]:
    sys.exit(0)
if args[:3] == ["get", "secret", "jitsu-secrets"]:
    lookups = root / "lookups"
    count = int(lookups.read_text()) if lookups.exists() else 0
    lookups.write_text(str(count + 1))
    if os.environ.get("FAIL_FIRST_LOOKUP") == "1" and count == 0:
        sys.exit(1)  # a dropped connection: the lookup fails, it does not answer "not found"
    if "--ignore-not-found" in args and "name" in args:
        if secret.exists():
            print("secret/jitsu-secrets")
        sys.exit(0)
    if not secret.exists():
        sys.exit(1)
    for i, a in enumerate(args):
        if a == "-o" and args[i + 1].startswith("jsonpath="):
            path = args[i + 1][len("jsonpath="):].strip("'")
            if path.startswith("{.metadata.annotations."):
                file = notes / path[len("{.metadata.annotations."):].rstrip("}")
                if file.exists():
                    print(file.read_text(), end="")
            else:
                key = path.split("{.data.")[1].rstrip("}")
                if key in os.environ.get("FAIL_READ", "").split(","):
                    sys.exit(1)  # a transient failure of kubectl: the read fails, it is not an empty answer
                stale = json.loads(os.environ.get("STALE_READS", "{}"))
                if key in stale:
                    # an operator changed the value after this read: the file already holds the new one, the answer is the old one
                    print(base64.b64encode(stale[key].encode()).decode(), end="")
                    continue
                file = secret / key
                if file.exists():
                    print(base64.b64encode(file.read_bytes()).decode(), end="")
    sys.exit(0)
if args[:3] == ["annotate", "secret", "jitsu-secrets"]:
    notes.mkdir(exist_ok=True)
    for a in args[3:]:
        if a.startswith("-"):
            continue
        if a.endswith("-") and "=" not in a:
            (notes / a[:-1]).unlink(missing_ok=True)
        elif "=" in a:
            k, v = a.split("=", 1)
            (notes / k).write_text(v)
    sys.exit(0)
if args[:2] == ["rollout", "restart"] and args[2].split("/")[1] in os.environ.get("FAIL_RESTART", "").split(","):
    sys.exit(1)
if args[:3] == ["create", "secret", "generic"]:
    literals = {}
    for a in args:
        if a.startswith("--from-literal="):
            k, v = a[len("--from-literal="):].split("=", 1)
            literals[k] = v
    if "--dry-run=client" in args:
        print(json.dumps({"data": {k: base64.b64encode(v.encode()).decode() for k, v in literals.items()}}))
    else:
        secret.mkdir(exist_ok=True)
        for k, v in literals.items():
            (secret / k).write_text(v)
    sys.exit(0)
if args[:2] == ["patch", "secret"]:
    patch = json.loads(sys.stdin.read())
    secret.mkdir(exist_ok=True)
    for k, v in patch["data"].items():
        (secret / k).write_bytes(base64.b64decode(v))
    sys.exit(0)
if args[:2] == ["get", "deployment"]:
    existing = (root / "deployments").read_text().split() if (root / "deployments").exists() else []
    if args[2] in os.environ.get("FAIL_LOOKUP", "").split(","):
        print("Unable to connect to the server", file=sys.stderr)
        sys.exit(1)
    if "--ignore-not-found" in args:
        if args[2] in existing:
            print("deployment.apps/" + args[2])
        sys.exit(0)
    sys.exit(0 if args[2] in existing else 1)
sys.exit(0)
'''


class EnsureSecretsTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="jitsu-secrets-test-")
        self.root = Path(self.temp.name)
        self.bin = self.root / "bin"
        self.bin.mkdir()
        for tool in ("kubectl", "minikube"):
            path = self.bin / tool
            path.write_text(STUB)
            path.chmod(0o755)
        self.addCleanup(self.temp.cleanup)

    def secret_file(self, key, value=None):
        directory = self.root / "secret"
        directory.mkdir(exist_ok=True)
        if value is not None:
            (directory / key).write_text(value)
        return directory / key

    def calls(self):
        return [json.loads(line) for line in (self.root / "calls").read_text().splitlines()]

    def run_secrets(self, deployments=("rotor", "profiles"), fail_restart="", fail_lookup="", fail_read="", fail_first_lookup="", stale_reads=None, expect_failure=False):
        (self.root / "deployments").write_text("\n".join(deployments))
        (self.root / "calls").write_text("")
        (self.root / "lookups").unlink(missing_ok=True)
        env = dict(os.environ, PATH=f"{self.bin}:{os.environ['PATH']}", SECRETS_TEST_ROOT=str(self.root), NAMESPACE="test", FAIL_RESTART=fail_restart, FAIL_LOOKUP=fail_lookup, FAIL_READ=fail_read, FAIL_FIRST_LOOKUP=fail_first_lookup, STALE_READS=json.dumps(stale_reads or {}))
        result = subprocess.run(["bash", str(SCRIPT), "secrets"], env=env, capture_output=True, text=True, timeout=60)
        self.output = result.stdout + result.stderr
        if expect_failure:
            self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        else:
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        calls = [json.loads(line) for line in (self.root / "calls").read_text().splitlines()]
        return [c[3].split("/")[1] for c in calls if c[1:3] == ["rollout", "restart"]]

    def value(self, key):
        return (self.root / "secret" / key).read_text()

    def test_fresh_install_seeds_rotor_token_without_restart(self):
        restarted = self.run_secrets()
        self.assertEqual(restarted, [])
        self.assertTrue(self.value("RAW_AUTH_TOKENS"))
        self.assertEqual(self.value("ROTOR_RAW_AUTH_TOKENS"), self.value("RAW_AUTH_TOKENS"))
        self.assertEqual(self.value("ROTOR_AUTH_KEY"), self.value("RAW_AUTH_TOKENS"))

    def test_existing_install_without_the_key_is_seeded_and_nothing_restarts(self):
        # The chart reads the key with a secretKeyRef, so the helm upgrade that follows changes the pod spec and rolls rotor and profiles itself.
        self.secret_file("RAW_AUTH_TOKENS", "existing-token")
        restarted = self.run_secrets()
        self.assertEqual(self.value("ROTOR_RAW_AUTH_TOKENS"), "existing-token")
        self.assertEqual(restarted, [])
        self.assertFalse((self.root / "annotations" / "rotor-restart-pending").exists())
        self.assertFalse([c for c in self.calls() if c[1] == "annotate"])

    def test_empty_key_counts_as_missing(self):
        self.secret_file("RAW_AUTH_TOKENS", "existing-token")
        self.secret_file("ROTOR_RAW_AUTH_TOKENS", "")
        restarted = self.run_secrets()
        self.assertEqual(self.value("ROTOR_RAW_AUTH_TOKENS"), "existing-token")
        self.assertEqual(restarted, [])

    def test_provisioned_rotor_token_is_preserved_and_nothing_restarts(self):
        self.secret_file("RAW_AUTH_TOKENS", "existing-token")
        self.secret_file("ROTOR_RAW_AUTH_TOKENS", "own-rotor-token")
        restarted = self.run_secrets()
        self.assertEqual(self.value("ROTOR_RAW_AUTH_TOKENS"), "own-rotor-token")
        self.assertEqual(restarted, [])

    def test_provisioned_client_key_stays_with_the_provisioned_rotor_token(self):
        self.secret_file("RAW_AUTH_TOKENS", "existing-token")
        self.secret_file("ROTOR_RAW_AUTH_TOKENS", "own-rotor-token")
        self.secret_file("ROTOR_AUTH_KEY", "own-rotor-token")
        self.run_secrets()
        self.assertEqual(self.value("ROTOR_RAW_AUTH_TOKENS"), "own-rotor-token")
        self.assertEqual(self.value("ROTOR_AUTH_KEY"), "own-rotor-token")

    def test_client_key_follows_the_seeded_token_when_the_rotor_token_was_missing(self):
        self.secret_file("RAW_AUTH_TOKENS", "existing-token")
        self.secret_file("ROTOR_AUTH_KEY", "stale-key")
        self.run_secrets()
        self.assertEqual(self.value("ROTOR_RAW_AUTH_TOKENS"), "existing-token")
        self.assertEqual(self.value("ROTOR_AUTH_KEY"), "existing-token")

    # A read that FAILS (a dropped connection, an expired credential) is not an empty answer: taking it for "the token was never provisioned" would
    # generate a new token and patch it over the provisioned ones of every service.
    def test_a_failed_read_stops_the_script_and_leaves_the_secret_alone(self):
        for key in ("RAW_AUTH_TOKENS", "ROTOR_RAW_AUTH_TOKENS", "ROTOR_AUTH_TOKENS", "ROTOR_AUTH_KEY", "BULKER_AUTH_KEY"):
            with self.subTest(key=key):
                self.secret_file("RAW_AUTH_TOKENS", "existing-token")
                self.secret_file("BULKER_AUTH_KEY", "existing-token")
                self.secret_file("ROTOR_RAW_AUTH_TOKENS", "own-rotor-token")
                self.secret_file("ROTOR_AUTH_TOKENS", "own-salt.own-hash")
                self.secret_file("ROTOR_AUTH_KEY", "own-rotor-key")
                self.run_secrets(fail_read=key, expect_failure=True)
                self.assertEqual(self.value("RAW_AUTH_TOKENS"), "existing-token")
                self.assertEqual(self.value("ROTOR_RAW_AUTH_TOKENS"), "own-rotor-token")
                self.assertEqual(self.value("ROTOR_AUTH_TOKENS"), "own-salt.own-hash")
                self.assertEqual(self.value("ROTOR_AUTH_KEY"), "own-rotor-key")
                written = [c for c in self.calls() if c[1:3] in (["create", "secret"], ["patch", "secret"])]
                self.assertEqual(written, [], "nothing may be written after a failed read")

    # Rotor reads a hashed list (ROTOR_AUTH_TOKENS) and gives it precedence over the raw one, so an install that holds only the hashed list is a provisioned
    # rotor: seeding the raw list and the client key from the shared token would replace the key that matches the hashes, and the console would get a 401
    # (review of 15 Dec 2026).
    def test_a_hashed_only_rotor_install_keeps_its_client_key_and_gets_no_raw_list(self):
        self.secret_file("RAW_AUTH_TOKENS", "existing-token")
        self.secret_file("ROTOR_AUTH_TOKENS", "salt.hash")
        self.secret_file("ROTOR_AUTH_KEY", "rotor-client-key")
        self.run_secrets()
        self.assertEqual(self.value("ROTOR_AUTH_KEY"), "rotor-client-key")
        # a provisioned secret is not written back, so a raw key that was never there is not created either
        self.assertFalse((self.root / "secret" / "ROTOR_RAW_AUTH_TOKENS").exists())
        self.assertEqual(self.value("ROTOR_AUTH_TOKENS"), "salt.hash")

    def test_a_hashed_list_that_is_only_separators_counts_as_missing(self):
        self.secret_file("RAW_AUTH_TOKENS", "existing-token")
        self.secret_file("ROTOR_AUTH_TOKENS", " , ,")
        self.secret_file("ROTOR_AUTH_KEY", "stale-key")
        self.run_secrets()
        self.assertEqual(self.value("ROTOR_RAW_AUTH_TOKENS"), "existing-token")
        self.assertEqual(self.value("ROTOR_AUTH_KEY"), "existing-token")

    # The first token of RAW_AUTH_TOKENS is the one every client sends, so moving another token to the front switches the clients at the next upgrade. Bulker and
    # syncctl read the list only when they start (envFrom), so a token they have not been restarted with gets a 401. Which one is first stays the operator's
    # switch (the test above), and the script says so when the switch is about to happen (review of 15 Dec 2026). It never prints a token.
    def test_moving_another_token_to_the_front_warns_that_the_clients_will_switch(self):
        self.secret_file("RAW_AUTH_TOKENS", "tokenNEW,tokenOLD")
        self.secret_file("BULKER_AUTH_KEY", "tokenOLD")
        self.secret_file("ROTOR_RAW_AUTH_TOKENS", "tokenOLD")
        self.secret_file("ROTOR_AUTH_KEY", "tokenOLD")
        self.run_secrets()
        # the behavior is unchanged: every client key is the first token
        self.assertEqual(self.value("BULKER_AUTH_KEY"), "tokenNEW")
        warning = " ".join(line for line in self.output.splitlines() if "[WARN]" in line)
        self.assertIn("[WARN]", warning)
        # what the script can say, and nothing it cannot verify: which variables, that every service reads the secret only when it starts, that a server must accept a
        # token before a client sends it, and that other services keep a copy of their own (rotor and profiles, the Reverse ETL runners) which it does not rotate
        # (reviews of 15 Dec 2026: every runbook step the script gave drew another service that holds a copy)
        for said in ("RAW_AUTH_TOKENS", "BULKER_AUTH_KEY", "only when it starts", "accept", "own copy", "Reverse ETL"):
            self.assertIn(said, warning)
        self.assertRegex(warning, r"(?i)restart")
        for not_said in ("To rotate:", "ROTOR_RAW_AUTH_TOKENS", "empty"):
            self.assertNotIn(not_said, warning)
        for secret in ("tokenNEW", "tokenOLD"):
            self.assertNotIn(secret, self.output)

    # On a default install this script seeded rotor's list and key from the shared token and keeps them as provisioned, so rotating the shared token does not
    # rotate them: rotor and profiles still accept the old token. Emptying ROTOR_RAW_AUTH_TOKENS makes the script seed the list and the key again from the new first
    # token, which is a shortcut for a throwaway cluster (review of 15 Dec 2026).
    def test_rotors_seeded_copy_of_the_shared_token_stays_until_it_is_emptied(self):
        self.secret_file("RAW_AUTH_TOKENS", "tokenOLD")
        self.run_secrets()
        self.assertEqual(self.value("ROTOR_RAW_AUTH_TOKENS"), "tokenOLD")
        self.assertEqual(self.value("ROTOR_AUTH_KEY"), "tokenOLD")
        # the shared token is rotated: rotor's copy is kept as provisioned
        self.secret_file("RAW_AUTH_TOKENS", "tokenNEW")
        self.run_secrets()
        self.assertEqual(self.value("BULKER_AUTH_KEY"), "tokenNEW")
        self.assertEqual(self.value("ROTOR_RAW_AUTH_TOKENS"), "tokenOLD")
        self.assertEqual(self.value("ROTOR_AUTH_KEY"), "tokenOLD")
        # emptied, it is seeded again, and the key moves with it
        self.secret_file("ROTOR_RAW_AUTH_TOKENS", "")
        self.run_secrets()
        self.assertEqual(self.value("ROTOR_RAW_AUTH_TOKENS"), "tokenNEW")
        self.assertEqual(self.value("ROTOR_AUTH_KEY"), "tokenNEW")

    # Rotor and console roll independently, so whoever moves rotor's copy by hand does it in stages, each a change of the secret. The script has to leave what is
    # provisioned alone at every stage, and it does.
    def test_rotors_copy_can_be_moved_in_stages_by_hand(self):
        self.secret_file("RAW_AUTH_TOKENS", "tokenOLD")
        self.run_secrets()
        self.assertEqual((self.value("ROTOR_RAW_AUTH_TOKENS"), self.value("ROTOR_AUTH_KEY")), ("tokenOLD", "tokenOLD"))
        # the shared token is rotated first, as documented
        self.secret_file("RAW_AUTH_TOKENS", "tokenNEW")
        # (a) rotor and profiles accept both
        self.secret_file("ROTOR_RAW_AUTH_TOKENS", "tokenOLD,tokenNEW")
        self.run_secrets()
        self.assertEqual((self.value("ROTOR_RAW_AUTH_TOKENS"), self.value("ROTOR_AUTH_KEY")), ("tokenOLD,tokenNEW", "tokenOLD"))
        # (b) console and ingest send the new one
        self.secret_file("ROTOR_AUTH_KEY", "tokenNEW")
        self.run_secrets()
        self.assertEqual((self.value("ROTOR_RAW_AUTH_TOKENS"), self.value("ROTOR_AUTH_KEY")), ("tokenOLD,tokenNEW", "tokenNEW"))
        # (c) the old one is retired
        self.secret_file("ROTOR_RAW_AUTH_TOKENS", "tokenNEW")
        self.run_secrets()
        self.assertEqual((self.value("ROTOR_RAW_AUTH_TOKENS"), self.value("ROTOR_AUTH_KEY")), ("tokenNEW", "tokenNEW"))

    # The comment above first_token says what the script can know and names what it does not rotate. This is a contract on the words (the behavior is tested above).
    def test_the_comment_names_the_copies_the_script_does_not_rotate(self):
        script = SCRIPT.read_text()
        start = script.index("# What this script says about RAW_AUTH_TOKENS")
        block = script[start : script.index("strip_rotor_blanks() {")]
        for said in ("envFrom", "dev-deploy.sh deploy", "ROTOR_RAW_AUTH_TOKENS", "ROTOR_AUTH_KEY", "RETL_CONSOLE_TOKEN"):
            self.assertIn(said, block)
        # `deploy` rolls only the pods that read rotor's credentials (they carry a checksum); the shared list reaches bulker and syncctl through envFrom, with no checksum, so
        # only a restart makes them drop a token that was removed (review of 15 Dec 2026)
        for said in ("restart", "bulker and syncctl", "no checksum"):
            self.assertIn(said, block)

    def test_no_warning_when_the_clients_keep_sending_the_same_token(self):
        for name, raw in {"a single token": "tokenOLD", "a token added after it": "tokenOLD,tokenNEW"}.items():
            with self.subTest(name):
                self.secret_file("RAW_AUTH_TOKENS", raw)
                self.secret_file("BULKER_AUTH_KEY", "tokenOLD")
                self.run_secrets()
                self.assertNotIn("[WARN]", self.output)
                self.assertEqual(self.value("BULKER_AUTH_KEY"), "tokenOLD")

    def test_no_warning_on_a_fresh_install_or_a_secret_without_a_client_key(self):
        self.run_secrets()
        self.assertNotIn("[WARN]", self.output)
        self.secret_file("RAW_AUTH_TOKENS", "tokenA")
        self.secret_file("BULKER_AUTH_KEY", "")
        self.run_secrets()
        self.assertNotIn("[WARN]", self.output)

    # Rotor drops the blank entries of a list with JavaScript's trim(), which also removes a byte-order mark and the Unicode spaces; the shell's [:space:] does not
    # remove the mark, and the other spaces depend on its locale. A list that Rotor reads as empty but the script reads as populated is not seeded, and rotor and
    # profiles then refuse to start (review of 15 Dec 2026). Only the decision "does this list hold a token" follows Rotor; what is written is not changed.
    def test_a_rotor_list_that_rotor_reads_as_empty_is_seeded_as_missing(self):
        blanks = {
            "a byte-order mark": "\ufeff",
            "a no-break space": "\u00a0",
            "marks and spaces between commas": "\ufeff,\u00a0, \u2003,\u3000",
            "a line separator": "\u2028",
        }
        for list_key in ("ROTOR_AUTH_TOKENS", "ROTOR_RAW_AUTH_TOKENS"):
            for name, blank in blanks.items():
                with self.subTest(list=list_key, blank=name):
                    self.secret_file("RAW_AUTH_TOKENS", "existing-token")
                    for other in ("ROTOR_AUTH_TOKENS", "ROTOR_RAW_AUTH_TOKENS"):
                        self.secret_file(other, "")
                    self.secret_file(list_key, blank)
                    self.secret_file("ROTOR_AUTH_KEY", "stale-key")
                    self.run_secrets()
                    self.assertEqual(self.value("ROTOR_RAW_AUTH_TOKENS"), "existing-token")
                    self.assertEqual(self.value("ROTOR_AUTH_KEY"), "existing-token")

    def test_a_rotor_list_with_a_real_token_behind_a_byte_order_mark_is_kept_as_it_is(self):
        for list_key in ("ROTOR_AUTH_TOKENS", "ROTOR_RAW_AUTH_TOKENS"):
            with self.subTest(list=list_key):
                self.secret_file("RAW_AUTH_TOKENS", "existing-token")
                for other in ("ROTOR_AUTH_TOKENS", "ROTOR_RAW_AUTH_TOKENS"):
                    self.secret_file(other, "")
                self.secret_file(list_key, "\ufeffown-token")
                self.secret_file("ROTOR_AUTH_KEY", "own-key")
                self.run_secrets()
                self.assertEqual(self.value(list_key), "\ufeffown-token")
                self.assertEqual(self.value("ROTOR_AUTH_KEY"), "own-key")

    # The patch is a merge patch of what the script read earlier. A value that rotor already holds is the operator's, not the script's: an operator who removes the old
    # token from rotor's list or moves its key between the read and the patch must not have the old value written back (review of 15 Dec 2026). The script writes
    # rotor's two keys only when it seeds them. The stub answers the read with the old value and the file already holds the new one.
    def test_a_provisioned_rotor_value_changed_during_the_run_is_not_written_back(self):
        self.secret_file("RAW_AUTH_TOKENS", "tokenA")
        self.secret_file("ROTOR_RAW_AUTH_TOKENS", "tokenNEW")
        self.secret_file("ROTOR_AUTH_KEY", "tokenNEW")
        self.run_secrets(stale_reads={"ROTOR_RAW_AUTH_TOKENS": "tokenOLD,tokenNEW", "ROTOR_AUTH_KEY": "tokenOLD"})
        self.assertEqual(self.value("ROTOR_RAW_AUTH_TOKENS"), "tokenNEW")
        self.assertEqual(self.value("ROTOR_AUTH_KEY"), "tokenNEW")

    # Which token is the shared one is decided by the rule rotor uses for a blank entry: an entry that is only a byte-order mark is not a token for rotor, and seeding
    # rotor with it makes rotor and profiles refuse to start (review of 15 Dec 2026).
    def test_the_shared_token_is_the_first_entry_rotor_reads_as_a_token(self):
        self.secret_file("RAW_AUTH_TOKENS", "\ufeff,\u00a0, tokenA ,tokenB")
        self.run_secrets()
        for key in ("ROTOR_RAW_AUTH_TOKENS", "ROTOR_AUTH_KEY", "BULKER_AUTH_KEY", "SYNCCTL_AUTH_KEY"):
            self.assertEqual(self.value(key), "tokenA", key)

    def test_a_shared_list_of_blanks_for_rotor_counts_as_missing(self):
        self.secret_file("RAW_AUTH_TOKENS", "\ufeff,\u00a0")
        self.run_secrets()
        token = self.value("BULKER_AUTH_KEY")
        self.assertRegex(token, r"^[0-9a-f]{32}$")
        self.assertEqual(self.value("ROTOR_RAW_AUTH_TOKENS"), token)

    # A list is read to its END, not to its first line: an entry can hold a newline (a secret written from a file), and rotor reads the entries after it. An entry of a
    # byte-order mark, a newline and another mark is blank for rotor, which then accepts the real token behind it; reading only up to the newline took the list for empty
    # and wrote the shared token over it and over its client key (review of 15 Dec 2026).
    def test_a_rotor_list_with_a_newline_inside_a_blank_entry_is_read_to_its_end(self):
        provisioned = "\ufeff\n\ufeff,own-token"
        for list_key in ("ROTOR_AUTH_TOKENS", "ROTOR_RAW_AUTH_TOKENS"):
            with self.subTest(list=list_key):
                self.secret_file("RAW_AUTH_TOKENS", "existing-token")
                for other in ("ROTOR_AUTH_TOKENS", "ROTOR_RAW_AUTH_TOKENS"):
                    self.secret_file(other, "")
                self.secret_file(list_key, provisioned)
                self.secret_file("ROTOR_AUTH_KEY", "own-token")
                self.run_secrets()
                self.assertEqual(self.value(list_key), provisioned)
                self.assertEqual(self.value("ROTOR_AUTH_KEY"), "own-token")

    # What a client sends is ONE token, and an HTTP client rejects a line break in an Authorization header, so an entry of the shared list that holds a newline is not a
    # token a client can send: it is skipped when the client token is chosen (review of 15 Dec 2026). A rotor list is judged by rotor's rule instead, where such an
    # entry is a token, so the same entry in rotor's own list still counts as provisioned.
    def test_a_shared_entry_with_a_newline_is_not_chosen_as_the_client_token(self):
        self.secret_file("RAW_AUTH_TOKENS", "current-token\nnext-token,current-token")
        self.run_secrets()
        for key in ("BULKER_AUTH_KEY", "SYNCCTL_AUTH_KEY", "ROTOR_AUTH_KEY", "ROTOR_RAW_AUTH_TOKENS"):
            self.assertEqual(self.value(key), "current-token", key)
        for key in ("REPOSITORY_AUTH_TOKEN", "CONSOLE_TOKEN", "CONFIG_SOURCE_HTTP_AUTH_TOKEN"):
            self.assertEqual(self.value(key), "service-admin-account:current-token", key)

    # No client can send an entry that holds a line break, but the servers accept it as it is, and the console also takes a credential from the __unsafe_token query
    # parameter and compares it verbatim: such an entry can still authenticate a caller. A list that holds only such entries is therefore kept, and a token a client
    # can send is added after them; replacing the list would answer those callers with a 401 (review of 15 Dec 2026). A list of blanks has nothing to keep.
    def test_a_shared_list_with_only_entries_a_client_cannot_send_is_kept_and_gets_a_client_token_added(self):
        for provisioned in ("a\nb", "a\nb,c\nd"):
            with self.subTest(provisioned=provisioned):
                self.secret_file("RAW_AUTH_TOKENS", provisioned)
                self.run_secrets()
                token = self.value("BULKER_AUTH_KEY")
                self.assertRegex(token, r"^[0-9a-f]{32}$")
                for key in ("RAW_AUTH_TOKENS", "CONSOLE_RAW_AUTH_TOKENS"):
                    self.assertEqual(self.value(key), provisioned + "," + token, key)
                for key in ("BULKER_AUTH_KEY", "SYNCCTL_AUTH_KEY", "ROTOR_AUTH_KEY", "ROTOR_RAW_AUTH_TOKENS", "CONSOLE_TOKEN"):
                    self.assertNotIn("\n", self.value(key), key)
                # the operator is told that the entries were kept and a token added, and no token is printed
                warning = " ".join(line for line in self.output.splitlines() if "[WARN]" in line)
                self.assertIn("kept", warning)
                self.assertNotIn(token, self.output.split("[WARN]")[1].split("\n")[0])

    # The console compares a non-empty credential verbatim, the __unsafe_token query parameter included, and grants the admin service account on a match: an entry of the
    # shared list that is only a byte-order mark or a Unicode space is a credential anybody can guess. Such an entry (blank by rotor's rule) is dropped from what is
    # written, alone or beside a real token, and an entry that has content and a line break stays (review of 15 Dec 2026).
    def test_an_entry_that_is_blank_for_rotor_is_never_written_to_the_lists_the_servers_read(self):
        cases = {
            "a mark and a no-break space only": ("\ufeff,\u00a0", None),
            "a mark beside a real token": ("\ufeff,realtoken", "realtoken"),
            "marks and spaces around a real token": ("\u00a0, \u2003,realtoken,\u3000", "realtoken"),
            "a blank entry beside an entry with a line break": ("a\nb,\ufeff", "a\nb"),
        }
        for name, (provisioned, kept) in cases.items():
            with self.subTest(name):
                self.secret_file("RAW_AUTH_TOKENS", provisioned)
                self.run_secrets()
                token = self.value("BULKER_AUTH_KEY")
                for key in ("RAW_AUTH_TOKENS", "CONSOLE_RAW_AUTH_TOKENS"):
                    value = self.value(key)
                    for blank in ("\ufeff", "\u00a0", "\u2003", "\u3000"):
                        self.assertNotIn(blank, value, f"{key} holds a blank entry")
                    if kept is None:
                        self.assertEqual(value, token, key)
                    elif kept == "realtoken":
                        self.assertEqual(value, "realtoken", key)
                        self.assertEqual(token, "realtoken")
                    else:
                        self.assertEqual(value, kept + "," + token, key)

    def test_a_rotor_entry_with_a_newline_in_it_still_counts_as_provisioned(self):
        for list_key in ("ROTOR_AUTH_TOKENS", "ROTOR_RAW_AUTH_TOKENS"):
            with self.subTest(list=list_key):
                self.secret_file("RAW_AUTH_TOKENS", "existing-token")
                for other in ("ROTOR_AUTH_TOKENS", "ROTOR_RAW_AUTH_TOKENS"):
                    self.secret_file(other, "")
                self.secret_file(list_key, "tok\nen")
                self.secret_file("ROTOR_AUTH_KEY", "own-key")
                self.run_secrets()
                self.assertEqual(self.value(list_key), "tok\nen")
                self.assertEqual(self.value("ROTOR_AUTH_KEY"), "own-key")

    def test_a_key_that_is_simply_absent_is_still_seeded(self):
        self.secret_file("RAW_AUTH_TOKENS", "existing-token")
        self.run_secrets()
        self.assertEqual(self.value("ROTOR_RAW_AUTH_TOKENS"), "existing-token")

    # The first lookup of the secret decides between "patch what is there" and "create it". A lookup that FAILS is not an answer of "not found": taking it for
    # one skipped every read, and the patch then replaced the provisioned tokens (RAW_AUTH_TOKENS too) with new ones.
    def test_a_failed_first_lookup_stops_the_script_and_leaves_the_secret_alone(self):
        self.secret_file("RAW_AUTH_TOKENS", "existing-token")
        self.secret_file("ROTOR_RAW_AUTH_TOKENS", "own-rotor-token")
        self.secret_file("ROTOR_AUTH_KEY", "own-rotor-key")
        self.run_secrets(fail_first_lookup="1", expect_failure=True)
        self.assertEqual(self.value("RAW_AUTH_TOKENS"), "existing-token")
        self.assertEqual(self.value("ROTOR_RAW_AUTH_TOKENS"), "own-rotor-token")
        self.assertEqual(self.value("ROTOR_AUTH_KEY"), "own-rotor-key")
        written = [c for c in self.calls() if c[1:3] in (["create", "secret"], ["patch", "secret"])]
        self.assertEqual(written, [], "nothing may be written after a failed lookup")

    def test_a_secret_that_is_absent_is_created(self):
        self.run_secrets()
        self.assertTrue(self.value("RAW_AUTH_TOKENS"))

    # RAW_AUTH_TOKENS is the list a server accepts (rotation: several tokens). What a client sends is ONE token, and the services read the keys below as one
    # bearer token: the whole list as a key never matches.
    def test_a_client_key_is_one_token_when_the_server_list_has_several(self):
        self.secret_file("RAW_AUTH_TOKENS", "tokenA, tokenB")
        self.run_secrets()
        # the lists a server accepts are written one entry per token (servers compare entries as they are, so a space around a token would never match)
        for key in ("RAW_AUTH_TOKENS", "CONSOLE_RAW_AUTH_TOKENS"):
            self.assertEqual(self.value(key), "tokenA,tokenB", key)
        # rotor's own list is seeded with one token, and every client key is one token
        for key in ("ROTOR_RAW_AUTH_TOKENS", "ROTOR_AUTH_KEY", "BULKER_AUTH_KEY", "SYNCCTL_AUTH_KEY"):
            self.assertEqual(self.value(key), "tokenA", key)
        for key in ("REPOSITORY_AUTH_TOKEN", "CONSOLE_TOKEN", "CONFIG_SOURCE_HTTP_AUTH_TOKEN"):
            self.assertEqual(self.value(key), "service-admin-account:tokenA", key)

    def test_a_list_without_a_token_counts_as_missing(self):
        self.secret_file("RAW_AUTH_TOKENS", " , ,")
        self.run_secrets()
        token = self.value("RAW_AUTH_TOKENS")
        self.assertRegex(token, r"^[0-9a-f]{32}$")
        self.assertEqual(self.value("ROTOR_AUTH_KEY"), token)

    # A token list is split on commas over the WHOLE value, as the servers do: a value that spans lines (a Secret written from a file, a list kept readable) is not
    # read up to its first newline. An entry that is blank (empty, spaces, a newline) is no token, in the shell, in Go and in rotor alike.
    # The servers compare each entry AS IT IS (console: findServiceAccount, bulker: the router), so what is written is one clean entry per token: a blank entry
    # in the list the console reads is a credential a blank bearer secret could match, and a token with a space around it is one no client sends (review of 7 Dec).
    def test_a_provisioned_rotor_list_that_spans_lines_is_kept_as_it_is(self):
        self.secret_file("RAW_AUTH_TOKENS", "existing-token")
        self.secret_file("ROTOR_RAW_AUTH_TOKENS", ",\n,rotor-token")
        self.secret_file("ROTOR_AUTH_KEY", "rotor-token")
        self.run_secrets()
        self.assertEqual(self.value("ROTOR_RAW_AUTH_TOKENS"), ",\n,rotor-token")
        self.assertEqual(self.value("ROTOR_AUTH_KEY"), "rotor-token")

    def test_a_server_list_that_spans_lines_is_written_without_blank_entries(self):
        self.secret_file("RAW_AUTH_TOKENS", ",\n tokenX \n,tokenY")
        self.run_secrets()
        for key in ("RAW_AUTH_TOKENS", "CONSOLE_RAW_AUTH_TOKENS"):
            self.assertEqual(self.value(key), "tokenX,tokenY", key)
        for key in ("ROTOR_RAW_AUTH_TOKENS", "ROTOR_AUTH_KEY", "BULKER_AUTH_KEY", "SYNCCTL_AUTH_KEY"):
            self.assertEqual(self.value(key), "tokenX", key)

    # What somebody provisioned for rotor is theirs: rotor compares what follows "Bearer " as it is, so a token with a leading space can be a working credential,
    # and a ROTOR_AUTH_KEY can be checked against a hash in ROTOR_AUTH_TOKENS. Rewriting either (trimming, cutting at a comma) would roll rotor and profiles and
    # leave callers with a credential that no longer matches (review of 7 Dec). Only the list the script seeds or derives is written in the clean form.
    def test_a_provisioned_rotor_list_and_key_are_kept_byte_for_byte(self):
        self.secret_file("RAW_AUTH_TOKENS", "tokenX")
        self.secret_file("ROTOR_RAW_AUTH_TOKENS", " lead-space-token,other")
        self.secret_file("ROTOR_AUTH_KEY", " lead-space-token")
        self.run_secrets()
        self.assertEqual(self.value("ROTOR_RAW_AUTH_TOKENS"), " lead-space-token,other")
        self.assertEqual(self.value("ROTOR_AUTH_KEY"), " lead-space-token")

    def test_a_provisioned_rotor_key_with_a_comma_is_not_cut(self):
        self.secret_file("RAW_AUTH_TOKENS", "tokenX")
        self.secret_file("ROTOR_RAW_AUTH_TOKENS", "hash-of-the-key-is-configured-elsewhere")
        self.secret_file("ROTOR_AUTH_KEY", "part-one,part-two")
        self.run_secrets()
        self.assertEqual(self.value("ROTOR_AUTH_KEY"), "part-one,part-two")

    def test_the_console_list_never_holds_a_blank_entry(self):
        # a first line of only blanks, a token after it: the old parser kept the blanks and the console compares them as they are
        for raw in (" \n,tokenX", " ,\t,tokenX", ",,tokenX,,", "\ntokenX\n"):
            with self.subTest(raw=raw):
                self.secret_file("RAW_AUTH_TOKENS", raw)
                self.run_secrets()
                for key in ("RAW_AUTH_TOKENS", "CONSOLE_RAW_AUTH_TOKENS", "ROTOR_RAW_AUTH_TOKENS"):
                    entries = self.value(key).split(",")
                    self.assertEqual(entries, ["tokenX"], f"{key} of {raw!r}")

    # What a client sends must be accepted by the servers as it is sent: every client key is one entry of the list the servers read, compared as it is.
    def test_every_client_key_is_an_entry_the_servers_accept_as_sent(self):
        self.secret_file("RAW_AUTH_TOKENS", ",\n tokenX \n,tokenY")
        self.run_secrets()
        server_entries = self.value("RAW_AUTH_TOKENS").split(",")
        console_entries = self.value("CONSOLE_RAW_AUTH_TOKENS").split(",")
        rotor_entries = self.value("ROTOR_RAW_AUTH_TOKENS").split(",")
        for key in ("BULKER_AUTH_KEY", "SYNCCTL_AUTH_KEY"):
            self.assertIn(self.value(key), server_entries, key)
        for key in ("REPOSITORY_AUTH_TOKEN", "CONSOLE_TOKEN", "CONFIG_SOURCE_HTTP_AUTH_TOKEN"):
            self.assertIn(self.value(key).split(":", 1)[1], console_entries, key)
        self.assertIn(self.value("ROTOR_AUTH_KEY"), rotor_entries)


if __name__ == "__main__":
    unittest.main()
