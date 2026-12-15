#!/usr/bin/env bash
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"

# Docker copies this directory even when the last patch has been removed.
mkdir -p patches

# A patch replacement may still be unstaged. Read the current patch paths
# from the lockfile so the build sees only the patches used by pnpm.
{
  git ls-files -z -- ':!.dockerignore' ':!.github' ':!*.env' ':!.env*' ':!patches'
  printf 'patches\0'
  yq -r -0 '.patchedDependencies[].path | select(test("^patches/[^/]+[.]patch$"))' pnpm-lock.yaml
} |
  tar --no-xattrs --no-recursion -czf - --null -T - |
  docker build --file scripts/security-npm.Dockerfile --output=type=cacheonly -
