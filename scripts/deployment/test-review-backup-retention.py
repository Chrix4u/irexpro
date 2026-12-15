import datetime as dt
import hashlib
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

spec=importlib.util.spec_from_file_location('retention',Path(__file__).with_name('review-backup-retention.py'))
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
A='a'*40;B='b'*40;C='c'*40
NOW=dt.datetime(2026,12,15,tzinfo=dt.timezone.utc)

class ReviewTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.root=Path(self.tmp.name).resolve();self.addCleanup(self.tmp.cleanup)
    def put(self,p,data):
        p.write_text(json.dumps(data));p.chmod(0o600)
    def make(self,n,revision,db='prod',valid=True):
        f=self.root/f'irexpro-fresh-restore-{n}';f.mkdir();d=f/'production.dump';d.write_bytes(b'backup');d.chmod(0o600)
        x={'completedAt':(NOW-dt.timedelta(days=n)).isoformat(),'candidateSha':revision,'dumpSizeBytes':6,'dumpSha256':hashlib.sha256(b'backup').hexdigest(),'migrationCount':93,'migrationDigest':'d'*64,'isolatedRestore':'PASS','sourceSnapshotMatches':True,'accountingStatus':'PASS'}
        self.put(f/'restore-verification.json',x);(f/'manifests').mkdir();self.put(f/'manifests/backup.json',{**x,'database':db,'dumpPath':str(d)})
        if not valid:d.write_bytes(b'broken')
        return f
    def result(self):return {r['directory']:r for r in m.review(self.root,A,B,NOW)['rows']}
    def test_retains_three_plus_active_and_rollback(self):
        for n,sha in [(1,C),(2,C),(3,C),(4,A),(5,B),(6,None)]:self.make(n,sha)
        r=self.result();self.assertEqual([x['decision'] for x in r.values()].count('RETAIN'),5);self.assertEqual(r['irexpro-fresh-restore-6']['decision'],'REVIEW_RETIREMENT')
    def test_missing_rollback_holds_older(self):
        for n in range(1,6):self.make(n,A if n==1 else C)
        self.assertEqual(self.result()['irexpro-fresh-restore-5']['decision'],'HOLD')
    def test_invalid_digest_and_symlink_hold(self):
        self.make(1,A,valid=False);f=self.make(2,B);(self.root/'irexpro-fresh-restore-link').symlink_to(f,target_is_directory=True)
        r=self.result();self.assertEqual(r['irexpro-fresh-restore-1']['decision'],'HOLD');self.assertEqual(r['irexpro-fresh-restore-link']['decision'],'HOLD')
    def test_database_groups_independent(self):
        self.make(1,A);self.make(2,B)
        for n in range(3,7):self.make(n,C,'other')
        self.assertEqual(self.result()['irexpro-fresh-restore-6']['decision'],'HOLD')
    def test_minimum_and_sha_fail_closed(self):
        with self.assertRaises(ValueError):m.review(self.root,A,B,NOW,2)
        with self.assertRaises(ValueError):m.review(self.root,'HEAD',B,NOW)

if __name__=='__main__':unittest.main()
