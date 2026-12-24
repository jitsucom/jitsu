{{/*
Expand the name of the chart.
*/}}
{{- define "jitsu-dev.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Create a default fully qualified app name.
*/}}
{{- define "jitsu-dev.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{/*
Create chart name and version as used by the chart label.
*/}}
{{- define "jitsu-dev.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Common labels
*/}}
{{- define "jitsu-dev.labels" -}}
helm.sh/chart: {{ include "jitsu-dev.chart" . }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/part-of: jitsu
{{- end }}

{{/*
Selector labels for a specific service
*/}}
{{- define "jitsu-dev.selectorLabels" -}}
app.kubernetes.io/name: {{ .name }}
app.kubernetes.io/instance: {{ .release }}
{{- end }}

{{/*
Host path to the project checkout, mounted into service containers.
No default on purpose — a baked-in path silently mounts an empty dir on
other machines. dev-deploy.sh always passes --set projectRoot=...
*/}}
{{- define "jitsu-dev.projectRoot" -}}
{{- required "projectRoot is not set. Deploy via helm/dev-deploy.sh, or pass --set projectRoot=<absolute path to your newjitsu checkout>" .Values.projectRoot -}}
{{- end }}

{{- define "jitsu-dev.reverseServiceAccount" -}}
{{- default (printf "%s-retl-runner" .Release.Name | trunc 63 | trimSuffix "-") .Values.reverseEtl.serviceAccount.name -}}
{{- end }}

{{/*
The value syncctl will use for one of its settings: a SYNCCTL_-prefixed name (env.syncctl, then env.common) wins,
as syncctl prefers it; otherwise env.syncctl, else the chart's default, which takes precedence over env.common
(see jitsu-dev.env). Call with (dict "ctx" . "key" "<NAME>" "default" "<value>").
*/}}
{{- define "jitsu-dev.syncctlSetting" -}}
{{- $syncctl := .ctx.Values.env.syncctl | default dict -}}
{{- $common := .ctx.Values.env.common | default dict -}}
{{- $prefixed := printf "SYNCCTL_%s" .key -}}
{{- if hasKey $syncctl $prefixed -}}{{- index $syncctl $prefixed -}}
{{- else if hasKey $common $prefixed -}}{{- index $common $prefixed -}}
{{- else if hasKey $syncctl .key -}}{{- index $syncctl .key -}}
{{- else -}}{{- .default -}}
{{- end -}}
{{- end }}

{{/* These settings have one owner: reverseEtl, not generic env overrides. */}}
{{- define "jitsu-dev.validateReverseEtl" -}}
{{- range $vars := list .Values.env.common .Values.env.syncctl -}}
{{- range $key := list "REVERSE_ENABLED" "REVERSE_RUNNER_IMAGE" "REVERSE_RUNTIME_SECRET" "REVERSE_SERVICE_ACCOUNT" "REVERSE_RUNNER_RESOURCES" "REVERSE_SCRATCH_SIZE_LIMIT" -}}
{{- if or (hasKey $vars $key) (hasKey $vars (printf "SYNCCTL_%s" $key)) -}}
{{- fail (printf "configure %s via reverseEtl values, not env.common/env.syncctl" $key) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- if .Values.reverseEtl.enabled -}}
{{- if not (gt (int .Values.scaling.syncctl.replicas) 0) -}}
{{- fail "reverseEtl.enabled requires scaling.syncctl.replicas > 0" -}}
{{- end -}}
{{- if not (trim .Values.reverseEtl.runnerImage) -}}
{{- fail "reverseEtl.runnerImage is required when enabled" -}}
{{- end -}}
{{- if not (trim .Values.reverseEtl.runtimeSecret) -}}
{{- fail "reverseEtl.runtimeSecret is required when enabled" -}}
{{- end -}}
{{- if not .Values.reverseEtl.serviceAccount.create -}}
{{- if not .Values.reverseEtl.serviceAccount.name -}}
{{- fail "reverseEtl.serviceAccount.name is required when create=false" -}}
{{- end -}}
{{- if .Values.reverseEtl.serviceAccount.annotations -}}
{{- fail "annotate the existing service account externally when create=false" -}}
{{- end -}}
{{- end -}}
{{- $pods := include "jitsu-dev.syncctlSetting" (dict "ctx" . "key" "PODS_SERVICE_ACCOUNT" "default" "sync-pod") -}}
{{- $preflight := include "jitsu-dev.syncctlSetting" (dict "ctx" . "key" "PREFLIGHT_SERVICE_ACCOUNT" "default" "sync-preflight") | default $pods -}}
{{- if has (include "jitsu-dev.reverseServiceAccount" .) (list "sync-pod" "sync-preflight" "syncctl" "default" $pods $preflight) -}}
{{- fail (printf "reverseEtl requires a dedicated service account, not sync-pod/sync-preflight/syncctl/default or the sync Pods' accounts (%s, %s)" $pods $preflight) -}}
{{- end -}}
{{- end -}}
{{- end }}

{{/*
Computed console URL: use in-cluster service when console is deployed, otherwise fall back to env.common.CONSOLE_URL
*/}}
{{- define "jitsu-dev.consoleUrl" -}}
{{- if gt (int .Values.scaling.console.replicas) 0 -}}
http://console:3000
{{- else -}}
{{ required "console is disabled (scaling.console.replicas: 0) but env.common.CONSOLE_URL is not set — services have no console to reach" .Values.env.common.CONSOLE_URL }}
{{- end -}}
{{- end }}

{{/*
Dependency connection URLs (KAFKA_BOOTSTRAP_SERVERS, DATABASE_URL,
CLICKHOUSE_URL, MONGODB_URL) are not computed here: they come from the
`jitsu-deps-urls` Secret published by the ../helm-deps chart, consumed via
envFrom in each service template. env.common overrides still win because
explicit env entries take precedence over envFrom.
*/}}

{{/*
Container env, merged so every name is emitted exactly once — Helm 4 applies
manifests with server-side apply, which rejects duplicate env names
(helm/helm#31529); Helm 3 silently used the last entry.

Value precedence (which definition wins on a name clash), lowest first:
  env.common < computed console/service URLs < template defaults ("extra") < env.<service>
(computed URLs must beat env.common: the in-cluster CONSOLE_URL already folds
in env.common.CONSOLE_URL as its own fallback via jitsu-dev.consoleUrl.)

Emission order (independent of precedence) is chart-provided bases first, user
config last — by the phase that produced each name's *winning* value, ordered:
computed, extra, env.common, env.<service>. Kubernetes $(VAR) expansion only
sees vars defined earlier in the list, so a name whose value references another
must render after it: a user override like env.common.A="$(HTTP_PORT)" emits
after the chart's HTTP_PORT, and even env.<service>.CONSOLE_URL="$(HTTP_PORT)"
(overriding a computed key) emits at the service phase, after HTTP_PORT.
Limitation: two overrides in the *same* phase referencing each other still
order alphabetically — expansion between them is not guaranteed.

Args (dict):
  ctx      — root template context (required)
  service  — key into .Values.env for per-service overrides (required)
  extra    — dict of service-specific defaults the template used to hardcode
  exclude  — list of names the template emits manually (valueFrom entries),
             so a per-service override can't duplicate them
*/}}
{{- define "jitsu-dev.env" -}}
{{- $ctx := .ctx -}}
{{- $consoleUrl := include "jitsu-dev.consoleUrl" $ctx -}}
{{- $computed := dict
      "CONSOLE_URL" $consoleUrl
      "REPOSITORY_URL" (printf "%s/api/admin/export/streams-with-destinations" $consoleUrl)
      "REPOSITORY_BASE_URL" (printf "%s/api/admin/export" $consoleUrl)
      "SCRIPT_ORIGIN" (printf "%s/api/s/javascript-library" $consoleUrl)
      "CONFIG_SOURCE" (printf "%s/api/admin/export/bulker-connections" $consoleUrl)
      "ROTOR_URL" "http://rotor:3401"
      "BULKER_URL" "http://bulker:3042"
      "INGEST_URL" "http://ingest:3049"
      "SYNCCTL_URL" "http://syncctl:3043"
-}}
{{- $common := $ctx.Values.env.common | default dict -}}
{{- $extra := .extra | default dict -}}
{{- $service := index $ctx.Values.env .service | default dict -}}
{{- $exclude := .exclude | default list -}}
{{- /* Winning value and its source phase per name. Overlay in low→high
       precedence order (env.common < computed < extra < service) so the last
       write wins; record which phase that was for emission ordering. */ -}}
{{- $winner := dict -}}
{{- $source := dict -}}
{{- range $phase := (list
      (dict "name" "common" "vars" $common)
      (dict "name" "computed" "vars" $computed)
      (dict "name" "extra" "vars" $extra)
      (dict "name" "service" "vars" $service)) }}
{{- range $k, $v := $phase.vars }}
{{- $_ := set $winner $k $v }}
{{- $_ := set $source $k $phase.name }}
{{- end }}
{{- end }}
{{- /* Emit each name once, grouped by the phase of its winning value, in
       bases-first order so referenced vars precede the vars that use them. */ -}}
{{- range $phase := (list "computed" "extra" "common" "service") }}
{{- range $k, $v := $winner }}
{{- if and (eq (get $source $k) $phase) (not (has $k $exclude)) }}
- name: {{ $k }}
  value: {{ $v | quote }}
{{- end }}
{{- end }}
{{- end }}
{{- end }}

{{/*
The rotor token of the pods that run rotor (rotor and profiles), read from the secret with a secretKeyRef and not only through envFrom. Rotor refuses to
start without a token. With envFrom alone the pod spec does not change when ensure_secrets adds the key to an existing secret, so a helm upgrade does not
roll the pods; a secretKeyRef puts the token into the pod spec, so the upgrade rolls them, and `optional` makes a secret without the key end in rotor's own
message ("No auth tokens provided") and not in a pod that cannot be created. Skipped when the values give the token themselves: one entry per name.
*/}}
{{- define "jitsu-dev.rotorTokenEnv" -}}
{{- $ctx := .ctx -}}
{{- $common := $ctx.Values.env.common | default dict -}}
{{- $service := index $ctx.Values.env .service | default dict -}}
{{- if not (or (hasKey $common "ROTOR_RAW_AUTH_TOKENS") (hasKey $service "ROTOR_RAW_AUTH_TOKENS")) }}
- name: ROTOR_RAW_AUTH_TOKENS
  valueFrom:
    secretKeyRef:
      name: jitsu-secrets
      key: ROTOR_RAW_AUTH_TOKENS
      optional: true
{{- end }}
{{- end -}}

{{/*
Checksums of the rotor credentials, as they are in the secret, put into the pod templates of the pods that read them. A changed value does not change a pod
spec, so without them a helm upgrade after ensure_secrets rewrote a credential left those pods running with the old one. The secret is read from the cluster
when helm upgrades (lookup): the upgrade rolls exactly the pods that read what changed, and a rerun after a failed one rolls them too. In `helm template`
there is no cluster and the checksum is the one of nothing.

There is one checksum for EACH credential and a pod carries only the one it reads. Console and ingest read ROTOR_AUTH_KEY (the client key); rotor and profiles
read ROTOR_RAW_AUTH_TOKENS and ROTOR_AUTH_TOKENS (the lists a server accepts, raw and hashed). Adding a second accepted token is a rotation that keeps the client key valid: it must roll rotor and
profiles, and not the console, which uses the Recreate strategy and would go offline.
*/}}
{{- define "jitsu-dev.rotorKeyChecksum" -}}
{{- $secret := lookup "v1" "Secret" .Release.Namespace "jitsu-secrets" | default dict -}}
{{- dig "data" "ROTOR_AUTH_KEY" "" $secret | sha256sum -}}
{{- end -}}

{{- define "jitsu-dev.rotorTokensChecksum" -}}
{{- $secret := lookup "v1" "Secret" .Release.Namespace "jitsu-secrets" | default dict -}}
{{- /* Both lists: rotor reads the hashed one (ROTOR_AUTH_TOKENS) and the raw one at start and gives the hashed one precedence, so a change of either must roll
       rotor and profiles. The values are base64, which has no "|", so the two cannot run into each other. */ -}}
{{- printf "%s|%s" (dig "data" "ROTOR_RAW_AUTH_TOKENS" "" $secret) (dig "data" "ROTOR_AUTH_TOKENS" "" $secret) | sha256sum -}}
{{- end -}}
