"use client";

import { useEffect, useState, type FormEvent } from "react";
import { createEligibilityApi } from "@irexpro/api-client/eligibility";
import type {
  EligibilityReviewDecision,
  EligibilityReviewQueueItem,
} from "@irexpro/types/eligibility";
import { useAuth } from "@/context/auth-context";
import { api } from "@/lib/api";
import { Alert, Badge, Button, Card, EmptyState } from "@/components/ui";

const eligibilityApi = createEligibilityApi(api);

const DECISIONS: Array<{
  value: EligibilityReviewDecision;
  label: string;
  description: string;
}> = [
  {
    value: "APPROVED",
    label: "Approve eligibility",
    description:
      "Records an approval for this country and the exact active policy snapshot shown below.",
  },
  {
    value: "DENIED",
    label: "Deny eligibility",
    description:
      "Records a denial for this country and the exact active policy snapshot shown below.",
  },
];

export default function EligibilityReviewsPage() {
  const { hasAdminRole } = useAuth();
  const [queue, setQueue] = useState<EligibilityReviewQueueItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedUserId, setSelectedUserId] = useState<string | null>(null);
  const [decision, setDecision] = useState<EligibilityReviewDecision>("APPROVED");
  const [reasonCode, setReasonCode] = useState("MANUAL_REVIEW_COMPLETE");
  const [reviewerNote, setReviewerNote] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [liveUserId, setLiveUserId] = useState("");
  const [liveConnectionId, setLiveConnectionId] = useState("");
  const [liveRevision, setLiveRevision] = useState("");
  const [liveFingerprint, setLiveFingerprint] = useState("");
  const [liveConfirmed, setLiveConfirmed] = useState(false);
  const [liveSubmitting, setLiveSubmitting] = useState(false);
  const [liveResult, setLiveResult] = useState<{ variant: "success" | "error"; text: string } | null>(null);

  async function submitLivePolicyApproval(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!liveConfirmed) {
      setLiveResult({ variant: "error", text: "Confirm the exact proposal fingerprint and revision before approving." });
      return;
    }
    const expectedProfileRevision = Number(liveRevision);
    if (!Number.isSafeInteger(expectedProfileRevision) || expectedProfileRevision <= 0) {
      setLiveResult({ variant: "error", text: "Expected profile revision must be a positive integer." });
      return;
    }
    setLiveSubmitting(true);
    setLiveResult(null);
    try {
      const res = await api.request<{ reviewFingerprint: string }>("/risk/account-live-policy/approve", {
        method: "POST",
        body: JSON.stringify({
          userId: liveUserId.trim(),
          brokerConnectionId: liveConnectionId.trim(),
          expectedProfileRevision,
          reviewFingerprint: liveFingerprint.trim(),
        }),
      });
      setLiveConfirmed(false);
      setLiveResult({
        variant: "success",
        text: `LIVE risk policy approved (fingerprint: ${res.reviewFingerprint}). Start a fresh LIVE trading session to bind this revision.`,
      });
    } catch (requestError) {
      setLiveResult({
        variant: "error",
        text: requestError instanceof Error ? requestError.message : "Unable to approve LIVE risk policy.",
      });
    } finally {
      setLiveSubmitting(false);
    }
  }


  useEffect(() => {
    if (!hasAdminRole) return;
    let cancelled = false;
    (async () => {
      try {
        const items = await eligibilityApi.listReviewQueue();
        if (!cancelled) setQueue(items);
      } catch (requestError) {
        if (!cancelled) {
          setError(
            requestError instanceof Error
              ? requestError.message
              : "Unable to load eligibility reviews.",
          );
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [hasAdminRole]);

  const selected = queue.find((item) => item.userId === selectedUserId) ?? null;
  const decisionMeta = DECISIONS.find((item) => item.value === decision) ?? DECISIONS[0];

  function selectReview(userId: string) {
    setSelectedUserId(userId);
    setDecision("APPROVED");
    setReasonCode("MANUAL_REVIEW_COMPLETE");
    setReviewerNote("");
    setConfirmed(false);
    setError(null);
  }

  async function submitReview(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected) return;

    const normalizedReason = reasonCode.trim().toUpperCase().replace(/[^A-Z0-9_]/g, "_");
    if (!normalizedReason) {
      setError("A review reason code is required.");
      return;
    }
    if (!confirmed) {
      setError("Confirm the reviewed eligibility decision before submitting it.");
      return;
    }

    setError(null);
    setSubmitting(true);
    try {
      await eligibilityApi.reviewUser(selected.userId, {
        policyVersion: selected.policyVersion,
        policyFingerprint: selected.policyFingerprint,
        decision,
        reasonCode: normalizedReason,
        ...(reviewerNote.trim() ? { reviewerNote: reviewerNote.trim() } : {}),
      });
      setQueue((current) => current.filter((item) => item.userId !== selected.userId));
      setSelectedUserId(null);
      setReviewerNote("");
      setConfirmed(false);
    } catch (requestError) {
      setError(
        requestError instanceof Error
          ? requestError.message
          : "Unable to record the eligibility review.",
      );
    } finally {
      setSubmitting(false);
    }
  }

  if (!hasAdminRole) {
    return (
      <>
        <h1>Access denied</h1>
        <Card title="Insufficient permissions">
          <Alert variant="error">Your account does not have admin access.</Alert>
        </Card>
      </>
    );
  }

  return (
    <>
      <h1>Eligibility reviews</h1>
      <p className="muted" style={{ marginBottom: "1.5rem" }}>
        Review jurisdictions that are not explicitly classified by policy. Explicitly blocked
        jurisdictions cannot be overridden here, and every decision is recorded as immutable
        evidence tied to the exact active policy snapshot.
      </p>

      {error && <Alert variant="error">{error}</Alert>}

      <div className="admin-appeals-grid">
        <Card title={`Pending reviews (${queue.length})`}>
          {loading ? (
            <p className="muted">Loading eligibility reviews…</p>
          ) : queue.length === 0 ? (
            <EmptyState
              icon="✓"
              title="No pending eligibility reviews"
              description="Jurisdictions requiring manual review will appear here."
            />
          ) : (
            <div className="admin-appeals-list">
              {queue.map((item) => {
                const isSelected = item.userId === selectedUserId;
                return (
                  <button
                    key={item.userId}
                    type="button"
                    className={`admin-appeal-card${isSelected ? " admin-appeal-card--selected" : ""}`}
                    aria-pressed={isSelected}
                    onClick={() => selectReview(item.userId)}
                  >
                    <span className="admin-appeal-card__contact break-long">
                      {item.email ?? item.userId}
                    </span>
                    <span className="admin-appeal-card__meta">
                      <Badge variant="warning">Review required</Badge>
                      <span>{item.countryCode}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </Card>

        <Card title="Compliance decision" className="admin-appeals-detail-card">
          {!selected ? (
            <EmptyState
              icon="📋"
              title="Select a review"
              description="Choose a pending jurisdiction review to inspect its policy context."
            />
          ) : (
            <div className="admin-appeals-detail">
              <div>
                <p className="text-sm muted">Account</p>
                <p className="break-long">{selected.email ?? selected.userId}</p>
              </div>

              <div className="admin-appeals-detail__reason">
                <p className="text-sm muted">Policy context</p>
                <p>
                  Country <strong>{selected.countryCode}</strong> · Policy{" "}
                  <strong>{selected.policyVersion}</strong>
                </p>
                <p className="text-sm muted break-long" style={{ marginTop: "0.35rem" }}>
                  Fingerprint: {selected.policyFingerprint}
                </p>
                <p className="text-sm muted" style={{ marginTop: "0.35rem" }}>
                  Current reason: {selected.reasonCode}
                </p>
              </div>

              <form onSubmit={submitReview}>
                <div className="input-group">
                  <label className="input-label" htmlFor="eligibility-decision">
                    Review outcome
                  </label>
                  <select
                    id="eligibility-decision"
                    className="input"
                    value={decision}
                    disabled={submitting}
                    onChange={(event) => {
                      setDecision(event.target.value as EligibilityReviewDecision);
                      setConfirmed(false);
                    }}
                  >
                    {DECISIONS.map((item) => (
                      <option key={item.value} value={item.value}>
                        {item.label}
                      </option>
                    ))}
                  </select>
                  <p className="text-sm muted admin-account-access__action-help">
                    {decisionMeta.description}
                  </p>
                </div>

                <div className="input-group">
                  <label className="input-label" htmlFor="eligibility-reason-code">
                    Reason code
                  </label>
                  <input
                    id="eligibility-reason-code"
                    className="input"
                    value={reasonCode}
                    onChange={(event) => {
                      setReasonCode(event.target.value);
                      setConfirmed(false);
                    }}
                    disabled={submitting}
                    maxLength={64}
                    required
                  />
                </div>

                <div className="input-group">
                  <label className="input-label" htmlFor="eligibility-review-note">
                    Reviewer note (optional)
                  </label>
                  <textarea
                    id="eligibility-review-note"
                    className="input admin-account-access__textarea"
                    value={reviewerNote}
                    onChange={(event) => setReviewerNote(event.target.value)}
                    disabled={submitting}
                    maxLength={2000}
                    rows={3}
                  />
                </div>

                <label className="admin-account-access__confirmation">
                  <input
                    type="checkbox"
                    checked={confirmed}
                    disabled={submitting}
                    onChange={(event) => setConfirmed(event.target.checked)}
                  />
                  <span>I confirm this reviewed jurisdiction decision for the policy snapshot shown above.</span>
                </label>

                <div className="admin-account-access__actions">
                  <Button
                    type="submit"
                    variant={decision === "APPROVED" ? "primary" : "danger"}
                    loading={submitting}
                  >
                    {submitting ? "Saving…" : decisionMeta.label}
                  </Button>
                </div>
              </form>
            </div>
          )}
        </Card>
      </div>

      <Card title="LIVE account risk policy approval (SUPER_ADMIN)" className="mt-4">
        <p className="muted text-sm" style={{ marginBottom: "1rem" }}>
          Approve an independently reviewed LIVE risk proposal using the exact User ID, Broker Connection ID,
          Profile Revision, and Review Fingerprint generated on the user&apos;s LIVE risk policy screen.
        </p>
        {liveResult && <Alert variant={liveResult.variant}>{liveResult.text}</Alert>}
        <form onSubmit={submitLivePolicyApproval} style={{ display: "grid", gap: "0.75rem", maxWidth: "600px" }}>
          <div className="input-group">
            <label className="input-label" htmlFor="live-policy-user-id">User ID</label>
            <input id="live-policy-user-id" className="input" value={liveUserId}
              onChange={(e) => setLiveUserId(e.target.value)} required disabled={liveSubmitting} />
          </div>
          <div className="input-group">
            <label className="input-label" htmlFor="live-policy-conn-id">Broker Connection ID</label>
            <input id="live-policy-conn-id" className="input" value={liveConnectionId}
              onChange={(e) => setLiveConnectionId(e.target.value)} required disabled={liveSubmitting} />
          </div>
          <div className="input-group">
            <label className="input-label" htmlFor="live-policy-revision">Expected Profile Revision</label>
            <input id="live-policy-revision" type="number" min="1" step="1" className="input" value={liveRevision}
              onChange={(e) => setLiveRevision(e.target.value)} required disabled={liveSubmitting} />
          </div>
          <div className="input-group">
            <label className="input-label" htmlFor="live-policy-fingerprint">Review Fingerprint</label>
            <input id="live-policy-fingerprint" className="input" value={liveFingerprint}
              onChange={(e) => setLiveFingerprint(e.target.value)} required disabled={liveSubmitting} />
          </div>
          <label className="admin-account-access__confirmation">
            <input type="checkbox" checked={liveConfirmed} disabled={liveSubmitting}
              onChange={(e) => setLiveConfirmed(e.target.checked)} />
            <span>I confirm independent review of this LIVE account risk policy proposal.</span>
          </label>
          <div className="admin-account-access__actions">
            <Button type="submit" variant="primary" loading={liveSubmitting}>
              {liveSubmitting ? "Approving…" : "Approve LIVE risk policy"}
            </Button>
          </div>
        </form>
      </Card>
    </>
  );
}
