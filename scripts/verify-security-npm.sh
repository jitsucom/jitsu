#!/usr/bin/env bash
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"

# Capture pending edits to tracked files without Git credentials or runner
# artifacts. Include tests that the production image's .dockerignore omits.
git ls-files -z -- ':!.dockerignore' ':!.github' ':!*.env' ':!.env*' |
  tar --no-xattrs -czf - --null -T - |
  docker build --file scripts/security-npm.Dockerfile --output=type=cacheonly -
