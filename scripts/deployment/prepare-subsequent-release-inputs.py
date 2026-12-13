#!/usr/bin/env python3
"""Prepare REVIEW-ONLY workflow inputs using read-only GitHub metadata.

The human supplies a separately reviewed baseline for the candidate. This tool
never queries a trading database, dispatches a workflow, or approves a release.
The existing protected workflow and operator checks remain authoritative.
"""
import argparse
import hashlib
import json
import re
import subprocess
from pathlib import Path

REPO = 'Chrix4u/irexpro'
WORKFLOW = 'hosted-runtime-build.yml'
PREFIXES = ('irexpro-combined-runtime-manifest-', 'irexpro-node-runtime-candidate-', 'irexpro-ai-runtime-candidate-')


def require(condition, message):
    if not condition:
        raise ValueError(message)


def full_sha(value):
    return isinstance(value, str) and re.fullmatch(r'[0-9a-f]{40}', value) is not None


def prepare(sha, run, artifacts, baseline, label):
    require(full_sha(sha), 'exact main SHA required')
    require(isinstance(label, str) and re.fullmatch(r'[A-Za-z0-9 ._-]{1,120}', label) and label.strip(), 'operator label invalid')
    require(isinstance(baseline, dict) and baseline.get('candidateSha') == sha and full_sha(baseline.get('predecessorSha')), 'reviewed baseline must bind candidate and predecessor')
    require(baseline['predecessorSha'] != sha, 'candidate already equals predecessor')
    require(isinstance(run, dict) and type(run.get('id')) is int and run['id'] > 0 and run.get('head_sha') == sha and run.get('head_branch') == 'main' and run.get('event') == 'push' and run.get('path') == '.github/workflows/' + WORKFLOW and run.get('status') == 'completed' and run.get('conclusion') == 'success' and (run.get('head_repository') or {}).get('full_name') == REPO, 'exact main build not successful')
    require(isinstance(artifacts, list), 'artifact inventory required')
    for prefix in PREFIXES:
        require(sum(a.get('name') == prefix + sha and a.get('expired') is False for a in artifacts) == 1, 'missing, expired or duplicate runtime artifact')
    for k, lower in [('dispositions', 1), ('exceptions', 0), ('settlements', 1)]:
        n = baseline.get(k)
        require(type(n) is int and lower <= n <= 999999999, 'invalid reviewed ' + k)
    pending = baseline.get('pendingMigrations')
    require(isinstance(pending, list) and all(isinstance(x, str) and re.fullmatch(r'[A-Za-z0-9_-]+[0-9]{13}', x) for x in pending) and len(set(pending)) == len(pending), 'invalid reviewed pending migration list')
    return {'status': 'REVIEW_ONLY_NOT_AUTHORIZED', 'predecessorSha': baseline['predecessorSha'], 'workflow': 'production-maintenance.yml', 'inputs': {'approved-sha': sha, 'hosted-run-id': str(run['id']), 'operator-label': label, 'max-backup-age-minutes': '240', 'maintenance-kind': 'subsequent-release', 'expected-dispositions': str(baseline['dispositions']), 'expected-exceptions': str(baseline['exceptions']), 'expected-settlements': str(baseline['settlements']), 'expected-pending': json.dumps(pending, separators=(',', ':'))}, 'remainingChecks': ['Independently review the baseline and pending migrations for the exact candidate', 'Verify release attestations and complete exact-revision CI using the protected workflow', 'Require human confirmation and protected environment approval', 'Obtain fresh restore-verified backup and independent operational review', 'Execute software-only maintenance with existing safeguards; never start trading']}


def get(path):
    return json.loads(subprocess.check_output(['gh', 'api', path], text=True))


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--reviewed-baseline', type=Path, required=True)
    p.add_argument('--operator-label', required=True)
    args = p.parse_args()
    raw = args.reviewed_baseline.read_bytes()
    baseline = json.loads(raw)
    sha = get('repos/' + REPO + '/git/ref/heads/main')['object']['sha']
    require(full_sha(sha), 'invalid main revision')
    runs = get(f'repos/{REPO}/actions/workflows/{WORKFLOW}/runs?head_sha={sha}&event=push&branch=main&per_page=1')['workflow_runs']
    require(len(runs) == 1 and type(runs[0].get('id')) is int and runs[0]['id'] > 0, 'no exact main runtime build')
    run_id = runs[0]['id']
    run = get(f'repos/{REPO}/actions/runs/{run_id}')
    require(run.get('id') == run_id, 'runtime run identity mismatch')
    inventory = get(f'repos/{REPO}/actions/runs/{run_id}/artifacts?per_page=100')
    require(inventory.get('total_count') == len(inventory['artifacts']), 'incomplete artifact inventory')
    report = prepare(sha, run, inventory['artifacts'], baseline, args.operator_label)
    require(get('repos/' + REPO + '/git/ref/heads/main')['object']['sha'] == sha, 'main advanced during preparation')
    report['reviewedBaselineSha256'] = hashlib.sha256(raw).hexdigest()
    print(json.dumps(report, indent=2))


if __name__ == '__main__':
    main()
