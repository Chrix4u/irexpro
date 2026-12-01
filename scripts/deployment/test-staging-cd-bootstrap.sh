#!/usr/bin/env bash
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT_DIR
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
readonly REPO_ROOT
WORKFLOW="$REPO_ROOT/.github/workflows/staging-deploy.yml"
RESEARCH_WORKFLOW="$REPO_ROOT/.github/workflows/six-pair-research-run.yml"
DEPLOY_SCRIPT="$REPO_ROOT/scripts/deployment/deploy-staging.sh"

fail() {
  printf 'TEST FAILURE: %s\n' "$1" >&2
  exit 1
}

# Until an authenticated artifact-only cutover is independently accepted,
# no main release gate or repository variable may enable legacy VPS builds.
python3 - "$WORKFLOW" <<'PY'
import sys, yaml
workflow = yaml.safe_load(open(sys.argv[1]))
condition = workflow["jobs"]["deploy"].get("if", "")
expected = (
    "false && (github.event.workflow_run.conclusion == 'success' && "
    "github.event.workflow_run.head_branch == 'main' && vars.STAGING_CD_ENABLED == 'true')"
)
if not isinstance(condition, str) or " ".join(condition.split()) != expected:
    raise SystemExit("Legacy VPS build path must remain explicitly held during transition")
PY

# The following assertions intentionally search for literal shell expressions
# inside the workflow source; expansion would make the regression ineffective.
# shellcheck disable=SC2016
grep -Fq 'bootstrap_script="$(mktemp)"' "$WORKFLOW" ||
  fail 'Staging CD must create an out-of-tree bootstrap script.'

# shellcheck disable=SC2016
grep -Fq 'git show "${candidate_sha}:scripts/deployment/deploy-staging.sh" > "$bootstrap_script"' "$WORKFLOW" ||
  fail 'Staging CD must extract deploy-staging.sh from the authorized candidate SHA.'

# shellcheck disable=SC2016
grep -Fq 'bash "$bootstrap_script" "$candidate_sha"' "$WORKFLOW" ||
  fail 'Staging CD must execute the extracted candidate deployment script.'

# shellcheck disable=SC2016
if grep -Fq 'bash scripts/deployment/deploy-staging.sh "$candidate_sha"' "$WORKFLOW"; then
  fail 'Staging CD must not assume the currently deployed checkout already contains deploy-staging.sh.'
fi

# Staging deploy and model research share one mutable VPS checkout and must
# never run concurrently. A newer verified main deploy may preempt research
# bound to an older SHA because that research is no longer promotion-eligible.
# Research itself must not cancel an active checkout owner.
deploy_lock_count="$(grep -F -c 'group: irexpro-staging-worktree' "$WORKFLOW" || true)"
[[ "$deploy_lock_count" -eq 1 ]] ||
  fail 'Staging Deploy must hold the shared staging-worktree concurrency lock.'

# The lock must be job-level, not workflow-level. Trigger events whose job
# condition evaluates false must never consume/cancel the shared pending slot.
deploy_top_level_concurrency="$(grep -c '^concurrency:' "$WORKFLOW" || true)"
deploy_job_level_concurrency="$(grep -c '^    concurrency:' "$WORKFLOW" || true)"
[[ "$deploy_top_level_concurrency" -eq 0 ]] ||
  fail 'Staging Deploy concurrency must not be workflow-level.'
[[ "$deploy_job_level_concurrency" -eq 1 ]] ||
  fail 'Staging Deploy must acquire the shared lock at job level.'

grep -Fq 'cancel-in-progress: true' "$WORKFLOW" ||
  fail 'Staging Deploy must preempt stale work when a newer verified main SHA is ready.'

# The candidate deployment must synchronize the locked AI Python runtime before
# restarting the AI process. RRv2 daily Parquet materialization requires pyarrow.
grep -Fq 'sync_ai_python_dependencies' "$DEPLOY_SCRIPT" ||
  fail 'Staging deploy must synchronize locked AI Python dependencies.'
grep -Fq -- '--require-hashes' "$DEPLOY_SCRIPT" ||
  fail 'Staging AI Python dependency install must enforce lock hashes.'
grep -Fq 'requirements.lock' "$DEPLOY_SCRIPT" ||
  fail 'Staging AI Python dependency install must use requirements.lock.'
grep -Fq 'import pyarrow' "$DEPLOY_SCRIPT" ||
  fail 'Staging deploy must verify pyarrow before restarting AI.'

# ---------------------------------------------------------------------------
# Research Resilience V2 architecture invariants.
#
# The research workflow is a chain of bounded, independently resumable stage
# jobs. These assertions prove the properties that keep it safe under the
# GitHub-hosted six-hour job ceiling.
# ---------------------------------------------------------------------------

# 1. Every VPS-touching job must hold the shared staging-worktree lock at job
#    level, and must never cancel an active owner.
research_top_level_concurrency="$(grep -c '^concurrency:' "$RESEARCH_WORKFLOW" || true)"
[[ "$research_top_level_concurrency" -eq 0 ]] ||
  fail 'Six Pair Research concurrency must not be workflow-level.'

vps_job_count="$(python3 - "$RESEARCH_WORKFLOW" <<'PY'
import sys, yaml
data = yaml.safe_load(open(sys.argv[1]))
print(sum(1 for job in data["jobs"].values() if "concurrency" in job))
PY
)"
lock_count="$(grep -F -c 'group: irexpro-staging-worktree' "$RESEARCH_WORKFLOW" || true)"
[[ "$lock_count" -ge 12 ]] ||
  fail 'Six Pair Research must hold the shared staging-worktree lock in every stage job.'
[[ "$lock_count" -eq "$vps_job_count" ]] ||
  fail "Six Pair Research lock count ($lock_count) must equal its VPS-touching job count ($vps_job_count)."

research_cancel_false="$(grep -F -c 'cancel-in-progress: false' "$RESEARCH_WORKFLOW" || true)"
[[ "$research_cancel_false" -eq "$vps_job_count" ]] ||
  fail 'Every Six Pair Research stage job must use cancel-in-progress: false.'

pyarrow_preflight_count="$(grep -F -c 'AI Python runtime is missing locked pyarrow support' "$RESEARCH_WORKFLOW" || true)"
plan_bound_stage_count="$(grep -F -c 'orchestration plan candidate mismatch' "$RESEARCH_WORKFLOW" || true)"
[[ "$plan_bound_stage_count" -eq 15 ]] ||
  fail 'Expected exactly 15 plan-bound research stages after adding three qualification stages.'
[[ "$pyarrow_preflight_count" -eq "$plan_bound_stage_count" ]] ||
  fail 'Every post-init plan-bound research stage must fail fast when locked pyarrow support is missing.'

# 2. No job may rely on surviving the GitHub-hosted six-hour ceiling, and the
#    monolithic >6h timeout is prohibited.
timeout_over_ceiling="$(python3 - "$RESEARCH_WORKFLOW" <<'PY'
import sys, yaml
data = yaml.safe_load(open(sys.argv[1]))
bad = [
    (name, job.get("timeout-minutes"))
    for name, job in data["jobs"].items()
    if not isinstance(job.get("timeout-minutes"), int)
    or job["timeout-minutes"] > 360
]
for name, value in bad:
    print(f"{name}={value}")
PY
)"
[[ -z "$timeout_over_ceiling" ]] ||
  fail "Research jobs must declare timeout-minutes <= 360 (violations: $timeout_over_ceiling)."
if grep -Eq 'timeout-minutes: *(4[3-9][0-9]|[5-9][0-9][0-9])' "$RESEARCH_WORKFLOW"; then
  fail 'Six Pair Research must not retain a monolithic >360 minute job timeout.'
fi

# 3. The single monolithic six-pair runner invocation is gone: collection is
#    split into one bounded job per pair and one bounded job per horizon.
runner_calls="$(grep -c "run_first_six_pair \\\\$" "$RESEARCH_WORKFLOW" || true)"
[[ "$runner_calls" -ge 11 ]] ||
  fail 'Expected at least 11 bounded runner invocations (init + 6 pairs + 3 horizons + summarize).'
for instrument in EURUSD GBPUSD USDJPY AUDUSD USDCAD USDCHF; do
  grep -Fq -- "--stage-instruments $instrument" "$RESEARCH_WORKFLOW" ||
    fail "Missing dedicated pair stage for $instrument."
done
for horizon in 1 5 10; do
  grep -Fq -- "--stage-horizons $horizon" "$RESEARCH_WORKFLOW" ||
    fail "Missing dedicated horizon stage for ${horizon}m."
done
grep -Fq -- '--stage init' "$RESEARCH_WORKFLOW" ||
  fail 'Missing the init stage that freezes the study cutoff and orchestration plan.'
grep -Fq -- '--stage summarize' "$RESEARCH_WORKFLOW" ||
  fail 'Missing the summarize stage that assembles the final study summary.'
qualification_calls="$(grep -F -c 'app.domain.training.model_qualification' "$RESEARCH_WORKFLOW" || true)"
[[ "$qualification_calls" -eq 3 ]] ||
  fail "Expected exactly three bounded model-qualification stages (found $qualification_calls)."
for horizon in 1 5 10; do
  grep -Fq "qualification-${horizon}m:" "$RESEARCH_WORKFLOW" ||
    fail "Missing dedicated model-qualification stage for ${horizon}m."
  grep -Fq "model_qualification_${horizon}m.json" "$RESEARCH_WORKFLOW" ||
    fail "Missing durable model-qualification report for ${horizon}m."
done
# shellcheck disable=SC2016
grep -Fq -- '--decision-time-before "$qualification_cutoff"' "$RESEARCH_WORKFLOW" ||
  fail 'Qualification stages must enforce the research-only decision-time cutoff.'
grep -Fq 'untouched_final_test_used !== false' "$RESEARCH_WORKFLOW" ||
  fail 'Qualification resume validation must reject reports that touched the final test tail.'
grep -Fq 'outer_validation_used_for_tuning !== false' "$RESEARCH_WORKFLOW" ||
  fail 'Qualification resume validation must reject reports with outer-validation tuning.'
monolithic_calls="$(python3 - "$RESEARCH_WORKFLOW" <<'PY'
import sys

lines = open(sys.argv[1], encoding="utf-8").read().splitlines()
violations = []
for index, line in enumerate(lines, start=1):
    if line.rstrip().endswith("run_first_six_pair \\"):
        if index >= len(lines) or "--stage " not in lines[index]:
            violations.append(str(index))
print(",".join(violations))
PY
)"
[[ -z "$monolithic_calls" ]] ||
  fail "Every runner invocation must be stage-scoped; the monolithic study call is prohibited (violations at lines: $monolithic_calls)."

# 4. Stage boundaries and sequential execution: jobs sharing the same GitHub
#    concurrency group must not fan out into multiple pending jobs, because
#    GitHub keeps at most one running and one pending member per group and may
#    cancel older pending members. Serialize the six pairs and three horizons.
if grep -q '^    strategy:' "$RESEARCH_WORKFLOW"; then
  fail 'Six Pair Research must not fan out collectors through a parallel matrix.'
fi
stage_graph="$(python3 - "$RESEARCH_WORKFLOW" <<'PY'
import sys, yaml
data = yaml.safe_load(open(sys.argv[1]))
jobs = data["jobs"]
problems = []
pairs = [f"pair-{p.lower()}" for p in
         ["EURUSD", "GBPUSD", "USDJPY", "AUDUSD", "USDCAD", "USDCHF"]]
horizons = [f"horizon-{h}m" for h in [1, 5, 10]]
qualifications = [f"qualification-{h}m" for h in [1, 5, 10]]

expected_pair_needs = {
    pairs[0]: ["validate"],
    **{
        pairs[index]: ["validate", pairs[index - 1]]
        for index in range(1, len(pairs))
    },
}
for pair, expected in expected_pair_needs.items():
    if jobs.get(pair, {}).get("needs") != expected:
        problems.append(f"{pair} must need exactly {expected}")

expected_horizon_needs = {
    horizons[0]: ["validate", pairs[-1]],
    horizons[1]: ["validate", horizons[0]],
    horizons[2]: ["validate", horizons[1]],
}
for horizon, expected in expected_horizon_needs.items():
    if jobs.get(horizon, {}).get("needs") != expected:
        problems.append(f"{horizon} must need exactly {expected}")
    if jobs.get(horizon, {}).get("if") != "needs.validate.outputs.run == 'true'":
        problems.append(f"{horizon} must be gated on the relevance decision")

expected_qualification_needs = {
    qualifications[0]: ["validate", horizons[-1]],
    qualifications[1]: ["validate", qualifications[0]],
    qualifications[2]: ["validate", qualifications[1]],
}
for qualification, expected in expected_qualification_needs.items():
    if jobs.get(qualification, {}).get("needs") != expected:
        problems.append(f"{qualification} must need exactly {expected}")
    if jobs.get(qualification, {}).get("if") != "needs.validate.outputs.run == 'true'":
        problems.append(f"{qualification} must be gated on the relevance decision")

if jobs.get("select-horizon", {}).get("needs") != ["validate", qualifications[-1]]:
    problems.append("select-horizon must need validate and the final qualification stage")
if "select-horizon" not in (jobs.get("final-model", {}).get("needs") or []):
    problems.append("final-model must need select-horizon")
if "final-model" not in (jobs.get("paper-promotion", {}).get("needs") or []):
    problems.append("paper-promotion must need final-model")
cleanup = jobs.get("cleanup", {})
if cleanup.get("if") != "${{ always() }}":
    problems.append("cleanup must run always")
print("; ".join(problems))
PY
)"
[[ -z "$stage_graph" ]] ||
  fail "Research stage graph is wrong: $stage_graph"

# 5. Superseded triggers and stages skip cleanly; expensive stages stay
#    guarded by the relevance decision and the exact-main check.
grep -Fq 'id: current' "$RESEARCH_WORKFLOW" ||
  fail 'Six Pair Research must expose an exact-main current-candidate decision.'
grep -Fq 'RESEARCH_SKIPPED reason=deployed_candidate_superseded' "$RESEARCH_WORKFLOW" ||
  fail 'Six Pair Research must report superseded deploy triggers as a clean skip.'
current_guard_count="$(grep -F -c "if: steps.current.outputs.current == 'true'" "$RESEARCH_WORKFLOW" || true)"
[[ "$current_guard_count" -ge 12 ]] ||
  fail 'Every research stage job must guard its VPS work on the exact-main decision.'
grep -Fq 'id: relevance' "$RESEARCH_WORKFLOW" ||
  fail 'Six Pair Research must classify research relevance before the heavy run.'
grep -Fq "if: steps.relevance.outputs.run == 'true'" "$RESEARCH_WORKFLOW" ||
  fail 'The expensive research stages must be guarded by the relevance decision.'

# 6. Candidate integrity: the init stage is allowed to create the plan, while
#    every post-init stage must verify the exact candidate-bound plan before work.
init_stage_bypass_count="$(grep -F -c 'export IREXPRO_INIT_STAGE=1' "$RESEARCH_WORKFLOW" || true)"
[[ "$init_stage_bypass_count" -eq 1 ]] ||
  fail 'Exactly one research init stage must be allowed to create the orchestration plan.'
# shellcheck disable=SC2016
grep -Fq 'if [[ "${IREXPRO_INIT_STAGE:-0}" != "1" ]]; then' "$RESEARCH_WORKFLOW" ||
  fail 'The shared staged prologue must exempt only the init stage from the pre-existing-plan check.'
plan_holds="$(grep -F -c 'staged execution requires the orchestration plan' "$RESEARCH_WORKFLOW" || true)"
[[ "$plan_holds" -ge 6 ]] ||
  fail 'Every post-init stage must fail closed when the orchestration plan is missing.'
plan_mismatches="$(grep -F -c 'orchestration plan candidate mismatch' "$RESEARCH_WORKFLOW" || true)"
[[ "$plan_mismatches" -ge 6 ]] ||
  fail 'Every post-init stage must reject an orchestration plan bound to another candidate.'
safe_plan_env_count="$(grep -F -c "IREXPRO_PLAN_PATH=\"\$PLAN_PATH\" node -e" "$RESEARCH_WORKFLOW" || true)"
[[ "$safe_plan_env_count" -ge 12 ]] ||
  fail 'Post-init plan readers must pass the readonly plan path through a distinct environment variable.'
if grep -Fq "plan_candidate=\"\$(PLAN_PATH=\"\$PLAN_PATH\" node -e" "$RESEARCH_WORKFLOW" ||
   grep -Fq "bootstrap_root=\"\$(PLAN_PATH=\"\$PLAN_PATH\" node -e" "$RESEARCH_WORKFLOW"; then
  fail 'A readonly PLAN_PATH must never be reused as a command-prefix environment assignment.'
fi

# 7. Expensive research is lineage-aware: irrelevant deploys skip retraining,
#    while operators retain an explicit manual rerun path.
grep -Fq 'workflow_dispatch:' "$RESEARCH_WORKFLOW" ||
  fail 'Six Pair Research must retain a manual rerun trigger.'
grep -Fq 'last-research-sha' "$RESEARCH_WORKFLOW" ||
  fail 'Six Pair Research must persist the evaluated-SHA lineage marker.'

# Without a successful/evaluated lineage, research must fail safe and retry.
# An unrelated later deploy must not hide a failed/timed-out model study.
grep -Fq 'No successful/evaluated research lineage exists yet. Fail safe:' "$RESEARCH_WORKFLOW" ||
  fail 'Research workflow must document fail-safe retry for an unresolved lineage.'
grep -Fq 'Retry until a research' "$RESEARCH_WORKFLOW" ||
  fail 'Research workflow must retain unresolved-lineage retry semantics.'

# 8. Long SSH-backed stages must emit periodic liveness evidence without
#    changing the stage process result. This keeps operators informed while
#    preserving the exact remote exit status.
grep -Fq 'RESEARCH_HEARTBEAT candidate=%s elapsed_seconds=%s' "$RESEARCH_WORKFLOW" ||
  fail 'Six Pair Research must emit periodic progress heartbeats.'
# shellcheck disable=SC2016
grep -Fq 'if wait "$research_pid"; then' "$RESEARCH_WORKFLOW" ||
  fail 'Six Pair Research must capture the remote research exit status explicitly.'
# shellcheck disable=SC2016
grep -Fq 'exit "$research_status"' "$RESEARCH_WORKFLOW" ||
  fail 'Six Pair Research must return the original remote research status.'

# 9. Bounded CPU parallelism, progress telemetry, and verified same-candidate
#    checkpoint resume remain enabled for every stage. The bounded-worker
#    contract is the one recovered by PR #146 after Run #55 exited 137: the
#    historical fixed bound (xgb_n_jobs=4) proved too aggressive for the
#    shared staging host, so every training stage must stay within [1-4] and
#    each XGBoost stage must declare its own bounded worker count.
grep -Fq 'export IREXPRO_RESEARCH_PROGRESS=1' "$RESEARCH_WORKFLOW" ||
  fail 'Six Pair Research must enable detailed stage/fold progress telemetry.'
grep -Eq 'export IREXPRO_XGB_N_JOBS=[1-4]' "$RESEARCH_WORKFLOW" ||
  fail 'Six Pair Research must request bounded XGBoost CPU parallelism.'
if grep -Eq 'export IREXPRO_XGB_N_JOBS=([5-9]|[0-9]{2,})' "$RESEARCH_WORKFLOW"; then
  fail 'Six Pair Research must never configure an unbounded XGBoost worker count.'
fi
xgb_stage_exports="$(grep -E -c 'export IREXPRO_XGB_N_JOBS=[1-4]' "$RESEARCH_WORKFLOW" || true)"
[[ "$xgb_stage_exports" -ge 5 ]] ||
  fail "Every XGBoost training stage must declare its own bounded worker count (found $xgb_stage_exports of at least 5)."
grep -Fq 'recovery=run55_exit137' "$RESEARCH_WORKFLOW" ||
  fail 'Six Pair Research must retain the Run #55 exit-137 recovery configuration provenance.'
# shellcheck disable=SC2016
grep -Fq 'export IREXPRO_RESEARCH_CANDIDATE_SHA="$candidate_sha"' "$RESEARCH_WORKFLOW" ||
  fail 'Six Pair Research must bind resume checkpoints to the exact candidate SHA.'
grep -Fq -- '--resume' "$RESEARCH_WORKFLOW" ||
  fail 'Six Pair Research must enable verified same-candidate checkpoint resume.'
# shellcheck disable=SC2016
if grep -Fq 'rm -rf "$OUTPUT_ROOT"' "$RESEARCH_WORKFLOW"; then
  fail 'Six Pair Research must not delete same-candidate checkpoints before a retry.'
fi
grep -Fq 'run-result.json.tmp' "$RESEARCH_WORKFLOW" ||
  fail 'Six Pair Research must write the top-level result atomically.'

# 10. Ancestor bootstrap stays guarded against data/corpus semantic changes
#     and remains a bounded first-parent search.
grep -Fq 'bootstrap_unsafe_pattern=' "$RESEARCH_WORKFLOW" ||
  fail 'Six Pair Research must guard ancestor bootstrap against data/corpus semantic changes.'
grep -Fq 'git rev-list --first-parent --max-count=20' "$RESEARCH_WORKFLOW" ||
  fail 'Six Pair Research must search bounded first-parent ancestry for resumable pair evidence.'
# shellcheck disable=SC2016
grep -Fq -- '--bootstrap-dir "$bootstrap_root"' "$RESEARCH_WORKFLOW" ||
  fail 'Six Pair Research must pass the validated ancestor bootstrap directory to the runner.'

# 11. Model promotion stays fail-closed: it must never enable live approval
#     and must re-verify that main has not moved before activation.
grep -Fq 'approved_for_live=false' "$RESEARCH_WORKFLOW" ||
  fail 'Research promotion must remain paper-only.'
grep -Fq 'reason=candidate_superseded_before_activation' "$RESEARCH_WORKFLOW" ||
  fail 'Research promotion must re-verify the candidate before runtime activation.'
grep -Fq 'approved_for_live !== false' "$RESEARCH_WORKFLOW" ||
  fail 'Research promotion must verify the runtime never reports a live-approved model.'

# 12. The cleanup job must only remove ephemeral runner material and must not
#     contain any duplicated research script.
cleanup_body="$(python3 - "$RESEARCH_WORKFLOW" <<'PY'
import sys, yaml
data = yaml.safe_load(open(sys.argv[1]))
steps = data["jobs"]["cleanup"]["steps"]
run = steps[-1].get("run", "")
print(len(run.strip().splitlines()))
PY
)"
[[ "$cleanup_body" -eq 1 ]] ||
  fail "The research cleanup job must only remove ephemeral SSH material (found $cleanup_body lines)."

# 13. The authoring generator must reproduce the same executable stage graph
#     and qualification contract. Textual comments/formatting may differ, but
#     executable job IDs, dependencies, timeouts and qualification invocations
#     must not drift.
generated_root="$(mktemp -d)"
trap 'rm -rf "$generated_root"' EXIT
mkdir -p "$generated_root/.github/workflows"
(
  cd "$generated_root"
  python3 "$REPO_ROOT/scripts/research/generate-six-pair-workflow.py" >/dev/null
)
generated_workflow="$generated_root/.github/workflows/six-pair-research-run.yml"
python3 - "$RESEARCH_WORKFLOW" "$generated_workflow" <<'PY'
import sys
import yaml

committed_path, generated_path = sys.argv[1:3]
with open(committed_path, encoding="utf-8") as handle:
    committed = yaml.safe_load(handle)
with open(generated_path, encoding="utf-8") as handle:
    generated = yaml.safe_load(handle)

committed_jobs = committed.get("jobs") or {}
generated_jobs = generated.get("jobs") or {}
if set(committed_jobs) != set(generated_jobs):
    raise SystemExit(
        "generator job IDs differ from committed workflow: "
        f"committed={sorted(committed_jobs)} generated={sorted(generated_jobs)}"
    )

for job_id in sorted(committed_jobs):
    for key in ("needs", "if", "timeout-minutes", "concurrency"):
        if committed_jobs[job_id].get(key) != generated_jobs[job_id].get(key):
            raise SystemExit(
                f"generator drift for {job_id}.{key}: "
                f"committed={committed_jobs[job_id].get(key)!r} "
                f"generated={generated_jobs[job_id].get(key)!r}"
            )

committed_text = open(committed_path, encoding="utf-8").read()
generated_text = open(generated_path, encoding="utf-8").read()
for text, label in ((committed_text, "committed"), (generated_text, "generated")):
    if text.count("app.domain.training.model_qualification") != 3:
        raise SystemExit(f"{label} workflow must invoke model qualification exactly three times")
    if text.count('--decision-time-before "$qualification_cutoff"') != 3:
        raise SystemExit(f"{label} workflow must bind every qualification stage to the research cutoff")
    for horizon in ("1", "5", "10"):
        if f"model_qualification_{horizon}m.json" not in text:
            raise SystemExit(f"{label} workflow is missing {horizon}m qualification report")
PY

printf 'Staging CD bootstrap and research-coordination regression tests passed.\n'
