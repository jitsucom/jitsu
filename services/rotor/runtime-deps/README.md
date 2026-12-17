# Rotor runtime dependencies

These packages stay outside the JavaScript bundle. `build.mts` reads this
manifest to choose the external modules, copies both manifests into `dist`, and
runs `npm ci --omit=dev` there. Native binaries are installed for the build
platform; dependency versions come from this lockfile.

To update a dependency, change its version in `package.json`, then regenerate
the lockfile from this directory without installing platform-specific binaries:

```sh
npm install --package-lock-only --ignore-scripts --workspaces=false
```

Commit both files and validate a clean `npm ci --omit=dev` on the target build
platform. Do not commit `node_modules`. The initial lockfile preserves the
installed dependency versions from rotor `2.15.0-beta.96`.

## Upgrading to MongoDB driver 7.10

Before deploying Rotor or the functions server, verify that each configured
MongoDB endpoint, including any proxy, supports MongoDB 4.4 or later (wire
version 9 or higher). Update older servers before rolling out the image.

Remove `useNewUrlParser` and `useUnifiedTopology` from saved destination URIs,
the destination's additional connection options, and any environment-supplied
MongoDB URLs. The previous Rotor driver accepted these obsolete options as
no-ops. Driver 7 rejects connections that specify either one.

The driver ignores the `timeoutMS` URI option. For the functions server's
`MONGODB_URL`, use `MONGODB_TIMEOUT_MS` to control socket inactivity (default
1,000 ms). Server selection and connection establishment each have a 60-second
timeout. For MongoDB destination URIs, the driver accepts `serverSelectionTimeoutMS`,
`connectTimeoutMS`, and `socketTimeoutMS` for those stages. An operation
spanning several stages can exceed any one of these timeouts.
