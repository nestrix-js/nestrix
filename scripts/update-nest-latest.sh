#!/usr/bin/env bash
# Nightly only, never committed: moves the workspace to the newest @nestjs/* 12.x.
set -euo pipefail
# The spikes pin 12.4.2. Left there, pnpm fills optional peers from them and installs several
# copies of @nestjs/core, which no real app has and which breaks tests that are fine.
# The packages that test one old version (conformance-*, *-nest12-*) keep theirs.
perl -pi -e 's/("\@nestjs\/[a-z-]+": ")(?=\d)/$1^/' spikes/p*-s?/package.json
# No version in the pattern: "@nestjs/*@^12" only rewrites the ranges and keeps the locked version.
pnpm update -r "@nestjs/*" --filter '!@nestrix-js/conformance-*' --filter '!@nestrix-js/spike-p0-s1-*'
pnpm dedupe
core() { (cd "$1/node_modules/@nestjs/core" && pwd -P); }
echo "Testing @nestjs/core $(node -p "require('$(core packages/nestjs)/package.json').version")"
if [ "$(core packages/nestjs)" != "$(core packages/testing)" ]; then
  echo "::error::More than one copy of @nestjs/core: failures below would not be real ones."
  exit 1
fi
