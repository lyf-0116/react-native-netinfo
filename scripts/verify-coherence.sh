#!/usr/bin/env bash
#
# Reproducible acceptance check for the VPN/dual-SIM coherence fix and the
# subscribe/unsubscribe churn fix (UID reczz28iE3TlulSU).
#
# Runs the two scenarios 200 times each through the real JS pipeline, checks
# the latency budgets, and writes:
#   artifacts/netinfo-raw-callbacks.jsonl      (grouped raw type/carrier/reachability)
#   artifacts/netinfo-field-alignment.json     (field-by-field raw vs page state)
#   artifacts/netinfo-coherence-report.json    (counts, timing, budgets, passed)
#
# Exit code is non-zero if any acceptance criterion fails.
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

export PATH="$HOME/.local/bin:$HOME/.local/node_modules/.bin:$PATH"

if [ ! -x "$ROOT/node_modules/.bin/jest" ]; then
  echo "Dependencies missing; running yarn install first."
  yarn install --no-immutable
fi

export NETINFO_WRITE_ARTIFACTS=1

echo "==> Running network coherence acceptance harness (200 runs x 2 scenarios)"
node_modules/.bin/jest --config jest.coherence.config.js --runInBand

echo "==> Checking coherence report"
node - <<'NODE'
const fs = require('node:fs');
const reportPath = 'artifacts/netinfo-coherence-report.json';
const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
const a = report.acceptance.scenarioA_vpnWifiToCellular;
const b = report.acceptance.scenarioB_subscriptionChurn;
const t = report.timing;
console.log(JSON.stringify({
  passed: report.passed,
  scenarioA: {runs: a.runs, failures: a.failures, alignmentMismatches: a.alignmentMismatches},
  scenarioB: {runs: b.runs, roundsPerRun: b.roundsPerRun, failures: b.failures, alignmentMismatches: b.alignmentMismatches},
  querySyncMs: t.singleQueryLibrarySyncMs,
  callbackToPageListenerMs: t.callbackToPageListenerMs,
  callbackToReactPageCommitMs: t.callbackToReactPageCommitMs,
  gates: report.gates,
}, null, 2));
if (!report.passed) {
  console.error('Coherence acceptance report is not passing.');
  process.exit(1);
}
NODE

echo "OK: coherence acceptance passed; artifacts written under $ROOT/artifacts"
