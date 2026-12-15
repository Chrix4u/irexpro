#!/usr/bin/env python3
"""Read-only review of restore-verified iRexPro backup dumps. Never deletes files."""
import argparse
import datetime as dt
import hashlib
import json
import re
from pathlib import Path

SHA = re.compile(r'^[0-9a-f]{40}$')
DIGEST = re.compile(r'^[0-9a-f]{64}$')


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def private_file(p):
    require(p.is_file() and not p.is_symlink() and not p.stat().st_mode & 0o077, 'private regular file required')
    return p


def read_json(p):
    return json.loads(private_file(p).read_text())


def digest(p):
    h = hashlib.sha256()
    with p.open('rb') as f:
        for block in iter(lambda: f.read(8 * 1024 * 1024), b''):
            h.update(block)
    return h.hexdigest()


def review(root, active, rollback, now, minimum=3):
    require(SHA.fullmatch(active) and SHA.fullmatch(rollback) and active != rollback, 'exact distinct active and rollback revisions required')
    require(type(minimum) is int and minimum >= 3, 'retain at least three verified dumps')
    require(root.is_dir() and not root.is_symlink() and root.resolve() == root, 'canonical root required')
    rows = []
    for folder in sorted(root.glob('irexpro-fresh-restore-*')):
        row = {'directory': folder.name, 'decision': 'HOLD', 'reason': 'unverified evidence'}
        rows.append(row)
        try:
            require(folder.is_dir() and not folder.is_symlink(), 'invalid backup directory')
            p = read_json(folder / 'restore-verification.json')
            dump = private_file(folder / 'production.dump')
            require(p.get('isolatedRestore') == 'PASS' and p.get('sourceSnapshotMatches') is True and p.get('accountingStatus') == 'PASS', 'restore proof incomplete')
            require(type(p.get('dumpSizeBytes')) is int and p['dumpSizeBytes'] > 0 and dump.stat().st_size == p['dumpSizeBytes'], 'dump size mismatch')
            require(isinstance(p.get('dumpSha256'), str) and DIGEST.fullmatch(p['dumpSha256']), 'invalid digest')
            when = dt.datetime.fromisoformat(p['completedAt'].replace('Z', '+00:00'))
            require(when.tzinfo is not None and when <= now, 'invalid completion time')
            manifest_dir = folder / 'manifests'
            require(manifest_dir.is_dir() and not manifest_dir.is_symlink(), 'manifest directory missing')
            manifests = [read_json(m) for m in sorted(manifest_dir.glob('*.json'))]
            matching = [m for m in manifests if all(m.get(k) == p.get(k) for k in ('completedAt','dumpSha256','dumpSizeBytes','migrationCount','migrationDigest')) and m.get('dumpPath') == str(dump)]
            require(len(matching) == 1 and isinstance(matching[0].get('database'), str) and matching[0]['database'], 'matching manifest missing or ambiguous')
            require(digest(dump) == p['dumpSha256'], 'dump digest mismatch')
            revision = p.get('candidateSha')
            require(revision is None or isinstance(revision, str) and SHA.fullmatch(revision), 'invalid revision')
            row.update(decision='VERIFIED', reason='verified dump and restore receipt', completedAt=when.astimezone(dt.timezone.utc).isoformat(), bytes=p['dumpSizeBytes'], candidateSha=revision, database=matching[0]['database'])
        except (OSError, ValueError, TypeError, KeyError, AttributeError):
            continue
    verified = sorted((r for r in rows if r['decision']=='VERIFIED'), key=lambda r:(r['completedAt'],r['directory']), reverse=True)
    # Never use different database identities as interchangeable recovery points.
    groups = {r['database'] for r in verified}
    for db in groups:
        group = [r for r in verified if r['database']==db]
        has_both = all(any(r['candidateSha']==sha for r in group) for sha in (active,rollback))
        for i,r in enumerate(group):
            if i < minimum or r['candidateSha'] in (active,rollback):
                r.update(decision='RETAIN',reason='latest verified set or active/rollback revision')
            elif not has_both:
                r.update(decision='HOLD',reason='active and rollback recovery points not both verified')
            else:
                r.update(decision='REVIEW_RETIREMENT',reason='older verified dump; check all external references and obtain explicit deletion approval')
    for r in rows:
        r.pop('database',None)
    return {'status':'REVIEW_ONLY_NO_DELETION','authority':'NONE','activeSha':active,'rollbackSha':rollback,'minimumRetainedPerDatabase':minimum,'rows':rows,'reviewCandidateBytes':sum(r['bytes'] for r in rows if r['decision']=='REVIEW_RETIREMENT')}


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('--root',type=Path,required=True)
    p.add_argument('--active-sha',required=True)
    p.add_argument('--rollback-sha',required=True)
    p.add_argument('--minimum-retained',type=int,default=3)
    a=p.parse_args()
    print(json.dumps(review(a.root,a.active_sha,a.rollback_sha,dt.datetime.now(dt.timezone.utc),a.minimum_retained),indent=2))


if __name__=='__main__':
    main()
