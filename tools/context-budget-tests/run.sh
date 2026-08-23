#!/usr/bin/env bash
# Deterministic test harness for the context-budget core.
# Compiles the extension modules + test driver to CommonJS (extension imports
# are extensionless; node ESM would reject them), then runs the assertions.
set -eu
cd "$(dirname "$0")/../.."

OUT=/tmp/context-budget-test-build
rm -rf "$OUT"

node /home/akram/Projects/ecommerce/node_modules/typescript/lib/tsc.js \
	--target es2022 --module commonjs --moduleResolution node \
	--strict --esModuleInterop --skipLibCheck --noUnusedLocals \
	--outDir "$OUT" \
	extensions/pi/context-budget/token-counter.ts \
	extensions/pi/context-budget/token-estimator.ts \
	extensions/pi/context-budget/budget-manager.ts \
	extensions/pi/context-budget/layer-compression.ts \
	extensions/pi/context-budget/layer-memory-prune.ts \
	extensions/pi/context-budget/layer-tool-truncate.ts \
	extensions/pi/context-budget/observability.ts \
	tools/context-budget-tests/run-tests.ts

node "$OUT/tools/context-budget-tests/run-tests.js"
