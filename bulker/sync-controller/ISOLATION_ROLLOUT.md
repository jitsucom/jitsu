# Connector isolation and fast shutdown

Process isolation is unconditional: all connector Pods use
`shareProcessNamespace: false`. There is no setting to turn sharing back on.

`SYNCCTL_SYNC_FAST_SHUTDOWN_IDS` controls only the optional shutdown supervisor:

- Empty (default): sidecar exits on lease loss and syncctl cleans up the Pod.
- Comma-separated exact sync IDs: enable the supervisor for those syncs only.
- `*`: enable it for every connector task, including inline spec/check/discover.

The selected source container runs its connector entrypoint beneath a shell
supervisor. On lease loss, the sidecar writes `/shared/terminate` and exits
nonzero. The watcher signals the supervisor, which exits immediately; Linux
then terminates the remaining processes in that container's PID namespace.
Normal SIGTERM/SIGINT is forwarded to the connector entrypoint, and the
supervisor waits for it to finish. Kubernetes enforces the Pod's configured
termination grace period if the connector does not stop. Connector entrypoints
must propagate graceful termination to any subprocesses they start.

The sentinel is a shutdown optimization, not a security boundary. A connector
can interfere with its own watcher or shared files. A failed sentinel write is
logged, and the nonzero sidecar exit still triggers controller Pod cleanup.

## Image inventory before enforcement

`SYNCCTL_SYNC_ALLOWED_IMAGE_PREFIXES` is comma separated; empty allows all images.
Use namespace boundaries, for example `airbyte/,jitsucom/`, rather than `airbyte`.
Matching is against the configured package string, so fully qualified registry
names need their own prefixes. Rejecting a manual task creates no Pod or Secret.
Rejected scheduled syncs lose their CronJob; Kubernetes background deletion also
removes its owned Jobs/Pods. Inventory and review exceptions before enabling it.

These read-only commands list source images without dumping Pod environments or
Secret contents. Set the intended context and namespace explicitly:

```sh
kubectl --context CONTEXT -n NAMESPACE get cronjobs \
  -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.spec.jobTemplate.spec.template.spec.containers[?(@.name=="source")].image}{"\n"}{end}'
kubectl --context CONTEXT -n NAMESPACE get pods \
  -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.spec.containers[?(@.name=="source")].image}{"\n"}{end}'
```

Also check configured manual-only sync packages and connectors offered for
spec/check/discover; running Pods and CronJobs alone do not cover those. Configure
prefixes only after all required images have been accounted for. Removing the
allowlist recreates eligible CronJobs on reconciliation but does not restore an
interrupted run.

## Webhook destinations and local addresses

A connector sync can write to a webhook destination whose URL the customer typed
in, and the sidecar sends those requests. syncctl therefore starts the sidecar
with `FETCH_FORBID_LOCAL=true`: it refuses to connect to private, loopback,
link-local (cloud metadata) and carrier-grade NAT (Tailscale) addresses. The
check runs on the address actually connected to, so it covers DNS answers that
change and every redirect hop. Jitsu's own ingest URLs are rewritten to
`LOCAL_INGEST_ENDPOINT` by the webhook writer and are not affected.

**Self-hosted installs: what stops working.** A webhook destination whose address is
private, loopback or link-local now fails. That includes an install's own
in-cluster ingest, unless it is recognised as Jitsu's own ingest: the rewrite to
`LOCAL_INGEST_ENDPOINT` needs both `GLOBAL_INGEST_ENDPOINT` (what identifies the
URL as Jitsu's ingest) and `LOCAL_INGEST_ENDPOINT` (where it is sent) to be set on
syncctl. With `GLOBAL_INGEST_ENDPOINT` unset, the ingest URL is treated as any
other URL and refused if it is private. Either set both, add the host to
`SYNCCTL_SYNC_FETCH_LOCAL_WHITELIST`, or turn the guard off as above.

- `SYNCCTL_SYNC_FETCH_FORBID_LOCAL`: `true` by default. Only `0`, `false`, `no` or
  `off` (any case) turns the guard off. Use that for a self-hosted install that
  syncs to a webhook on its own network. Any other value, a typo such as `ture` or a
  quoted `"true"` included, keeps the guard on, and syncctl logs a warning for it at
  start. syncctl also logs the effective value at start
  (`sync sidecar FETCH_FORBID_LOCAL=...`).
- `SYNCCTL_SYNC_FETCH_LOCAL_WHITELIST`: comma-separated hostnames that stay
  reachable while the guard is on.

The config loader ignores empty environment values, so an empty variable does not
override or clear a value that is set in `syncctl.env`.

A refused request fails with `connection to a non-public address is not allowed`.
Both settings are part of the Pod template, so changing either re-patches every
managed CronJob once when syncctl restarts.

## Rollout

1. Publish the updated sidecar and syncctl. Set the new sidecar image in syncctl,
   leaving fast-shutdown IDs empty. Deploy syncctl and verify existing CronJob
   templates reference the new sidecar. Keep existing process isolation.
2. After reviewing the image inventory, enable the image allowlist separately
   from the shutdown change. Confirm required manual and scheduled runs work.
3. Set `SYNCCTL_SYNC_FAST_SHUTDOWN_IDS` to one test sync ID. Verify that sync's
   CronJob gains the wrapper and `TERMINATE_SENTINEL`; other syncs stay unchanged.
   Existing running Pods are not retrofitted: use a newly created run.
4. With a real connector and disposable source/destination, verify spec, check,
   discover and read; successful completion; user cancellation; lease takeover;
   checkpoint/retry behavior; and a failed sentinel write. Check that source and
   sidecar stop and no overlapping reader remains after lease loss. The Go tests
   cover nonzero sidecar exit even when the sentinel is unavailable.
5. Expand the sync ID list, then use `*` only after representative connectors pass.
   Roll back supervision by clearing the ID list; isolation stays enabled. Keep
   the updated sidecar until all supervised Pods finish.

## Local regression tests

```sh
cd bulker
go test -short ./sync-controller ./sync-sidecar
docker pull alpine:3.22
docker pull python:3.12-slim
JITSU_TEST_DOCKER=1 go test -short -run TestConnectorSupervisorInContainer ./sync-controller
```

The Docker tests use real isolated PID namespaces and a non-root UID with Alpine
and Debian shells. They verify completion, lease loss with a TERM-ignoring
connector, and graceful SIGTERM cleanup. They use synthetic connectors and do
not replace a full Airbyte sync canary or a real Kubernetes lease takeover test.
