import importlib.util
from pathlib import Path
import copy
import unittest

spec = importlib.util.spec_from_file_location('preparation', Path(__file__).with_name('prepare-subsequent-release-inputs.py'))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

class PreparationTests(unittest.TestCase):
    def setUp(self):
        self.sha = 'a' * 40
        self.run = dict(id=123, head_sha=self.sha, head_branch='main', event='push', path='.github/workflows/' + m.WORKFLOW, status='completed', conclusion='success', head_repository={'full_name': m.REPO})
        self.artifacts = [dict(name=x + self.sha, expired=False) for x in m.PREFIXES]
        self.baseline = dict(candidateSha=self.sha, predecessorSha='b'*40, dispositions=248, exceptions=9, settlements=3, pendingMigrations=[])

    def prepare(self):
        return m.prepare(self.sha, self.run, self.artifacts, self.baseline, 'Fixture operator')

    def test_review_only(self):
        report = self.prepare()
        self.assertEqual(report['status'], 'REVIEW_ONLY_NOT_AUTHORIZED')
        self.assertNotIn('confirmation', report['inputs'])
        self.assertEqual(report['inputs']['expected-pending'], '[]')
        self.assertEqual(report['inputs']['hosted-run-id'], '123')

    def test_invalid_runs(self):
        original = copy.deepcopy(self.run)
        for key, value in [('head_sha','b'*40), ('head_branch','other'), ('event','pull_request'), ('status','in_progress'), ('conclusion','failure'), ('path','other'), ('head_repository',{'full_name':'other/repo'}), ('id',True)]:
            with self.subTest(key=key):
                self.run = {**original, key:value}
                with self.assertRaises(ValueError): self.prepare()

    def test_expired_missing_duplicate_artifacts(self):
        original = copy.deepcopy(self.artifacts)
        for artifacts in [original[:-1], [{**original[0], 'expired':True}, *original[1:]], original + original[:1]]:
            self.artifacts = artifacts
            with self.assertRaises(ValueError): self.prepare()

    def test_bad_baseline(self):
        original = copy.deepcopy(self.baseline)
        for key, value in [('candidateSha','c'*40), ('predecessorSha',self.sha), ('dispositions',0), ('exceptions',-1), ('settlements',True), ('pendingMigrations',None), ('pendingMigrations',['bad/name1796270005000']), ('pendingMigrations',['A1796270005000']*2)]:
            with self.subTest(key=key):
                self.baseline = {**original, key:value}
                with self.assertRaises(ValueError): self.prepare()

    def test_operator_label_validation(self):
        with self.assertRaises(ValueError): m.prepare(self.sha,self.run,self.artifacts,self.baseline,'$(bad)')

if __name__ == '__main__': unittest.main()
