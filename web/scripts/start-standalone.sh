#!/bin/sh
# Runs the standalone build the way the Docker image does (next start does not serve it).
set -e
cd "$(dirname "$0")/.."
rm -rf .next/standalone/public .next/standalone/.next/static
cp -r public .next/standalone/public
cp -r .next/static .next/standalone/.next/static
exec node .next/standalone/server.js
