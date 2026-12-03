#!/usr/bin/env bash
set -euo pipefail
cli=${1:?installed Tolmap launcher}
repo=${2:?repository checkout}
name=${3:?fixture name}
"$cli" build --graph "$repo/data/ci/$name.graph.json" --name "$name" --out parity-out --refs hand --resolution 1.1
"$cli" parity "$repo/data/$name.json" "parity-out/$name.json"
