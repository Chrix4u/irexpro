"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import {
  Alert,
  Badge,
  Card,
  DashboardShell,
  LoadingSpinner,
} from "@/components/ui";
import { useAuth } from "@/context/auth-context";
import { api } from "@/lib/api";
import { mapApiError } from "@/lib/error-mapping";
import type { RiskProfile } from "@irexpro/types";

type ProfileQuery = {
  ownerId: string;
  profile: RiskProfile | null;
  error: string | null;
};

function modeLabel(mode: unknown): string {
  switch (mode) {
    case "PAPER_ONLY": return "Paper only (PAPER_ONLY)";
    case "SEMI_AUTO": return "Semi-auto (SEMI_AUTO)";
    case "FULL_AUTO": return "Full auto (FULL_AUTO)";
    default: return "Unavailable";
  }
}

function isDisplayableProfile(value: RiskProfile | null, ownerId: string): value is RiskProfile {
  return !!value && value.userId === ownerId &&
    typeof value.killSwitchActive === "boolean" &&
    typeof value.maxDailyLossPercent === "string" &&
    /^\d+(?:\.\d+)?$/.test(value.maxDailyLossPercent) &&
    typeof value.maxDrawdownPercent === "string" &&
    /^\d+(?:\.\d+)?$/.test(value.maxDrawdownPercent);
}

export default function AiProtectionPage() {
  const { user, logout, restoring } = useAuth();
  const ownerId = user?.id;
  const [query, setQuery] = useState<ProfileQuery | null>(null);
  const [retry, setRetry] = useState(0);
  const current = !restoring && query?.ownerId === ownerId ? query : null;
  const profile = current?.profile ?? null;
  const error = current?.error ?? null;
  const [selectedMode, setSelectedMode] = useState<"PAPER_ONLY" | "SEMI_AUTO" | "FULL_AUTO" | null>(null);
  const [ackAccepted, setAckAccepted] = useState(false);
  const [savingMode, setSavingMode] = useState(false);
  const [saveMessage, setSaveMessage] = useState<{ variant: "success" | "error"; text: string } | null>(null);

  const effectiveMode = selectedMode ?? (profile?.allowedTradingModes as "PAPER_ONLY" | "SEMI_AUTO" | "FULL_AUTO" | undefined) ?? "PAPER_ONLY";
  const effectiveAck = ackAccepted || Boolean(profile?.riskAcknowledgementAccepted);

  async function saveTradingMode() {
    if (!ownerId || !profile) return;
    if (!effectiveAck) {
      setSaveMessage({ variant: "error", text: "Please check the risk acknowledgement box before saving." });
      return;
    }
    setSavingMode(true);
    setSaveMessage(null);
    try {
      const updated = await api.request<RiskProfile>("/risk/profile", {
        method: "PATCH",
        body: JSON.stringify({
          allowedTradingModes: effectiveMode,
          riskAcknowledgementAccepted: true,
        }),
      });
      setQuery({ ownerId, profile: updated, error: null });
      setSelectedMode(null);
      setSaveMessage({
        variant: "success",
        text: `Trading mode saved (${updated.allowedTradingModes}). Re-submit your LIVE risk policy proposal if trading LIVE.`,
      });
    } catch (requestError) {
      setSaveMessage({ variant: "error", text: mapApiError(requestError).message });
    } finally {
      setSavingMode(false);
    }
  }


  useEffect(() => {
    setQuery(null);
    if (restoring || !ownerId) return;
    let cancelled = false;
    api
      .getRiskProfile()
      .then((next) => {
        if (cancelled) return;
        if (!isDisplayableProfile(next, ownerId)) {
          setQuery({ ownerId, profile: null, error: "The server did not return a valid risk profile for this account." });
          return;
        }
        setQuery({ ownerId, profile: next, error: null });
      })
      .catch((requestError) => {
        if (!cancelled) setQuery({ ownerId, profile: null, error: mapApiError(requestError).message });
      });
    return () => {
      cancelled = true;
    };
  }, [ownerId, restoring, retry]);

  if (restoring) {
    return (
      <div style={{ padding: "3rem" }}>
        <LoadingSpinner text="Restoring session…" />
      </div>
    );
  }

  if (!user) {
    return (
      <div style={{ padding: "3rem", maxWidth: "680px", margin: "0 auto" }}>
        <Card title="Not signed in">
          <p className="muted">Sign in to view AI protection status.</p>
          <Link href="/login" className="btn btn--primary mt-4">
            Go to login
          </Link>
        </Card>
      </div>
    );
  }

  return (
    <DashboardShell
      user={user}
      onLogout={logout}
      activeRoute="/onboarding/risk"
      title="AI Protection"
    >
      <main className="workspace-page" aria-labelledby="ai-protection-title">
        <section className="workspace-hero">
          <div className="workspace-hero__copy">
            <p className="workspace-hero__eyebrow">
              Automatic account protection
            </p>
            <h1 id="ai-protection-title" className="workspace-hero__title">
              AI Protection
            </h1>
            <p className="workspace-hero__description">
              You do not need to configure trading risk. iRexPro applies
              server-managed safeguards to every AI decision before it can
              create exposure.
            </p>
          </div>
          <div className="workspace-hero__actions">
            <Badge variant={profile ? (profile.killSwitchActive ? "error" : "success") : "warning"}>
              {profile
                ? (profile.killSwitchActive ? "Trading protection active" : "Protection online")
                : (error ? "Protection status unavailable" : "Checking protection status…")}
            </Badge>
          </div>
        </section>

        {error && (
          <Card title="Risk profile unavailable">
            <Alert variant="error">{error}</Alert>
            <button type="button" className="btn btn--secondary mt-4"
              onClick={() => { setQuery(null); setRetry(value => value + 1); }}>
              Retry risk profile
            </button>
          </Card>
        )}

        {!profile && !error ? (
          <Card title="Loading AI protection">
            <LoadingSpinner text="Loading server-managed safeguards…" />
          </Card>
        ) : profile ? (
          <>
            {profile.killSwitchActive && (
              <Alert variant="warning">
                AI trading is currently stopped by the server-side kill switch.
                {profile.killSwitchReason
                  ? ` Reason: ${profile.killSwitchReason}`
                  : ""}
              </Alert>
            )}

              <Card title="LIVE trading permission" subtitle="Controls the maximum permitted real-money execution mode; DEMO sessions remain independent.">
              <p role="status">Current saved mode: <strong>{modeLabel(profile.allowedTradingModes)}</strong></p>
              <p className="muted text-sm">
                This is the saved profile setting, not proof of LIVE policy approval
                or an active trading session.
              </p>
              <p className="muted text-sm">
                Paper only blocks new LIVE orders, including on previously started sessions.
                Semi-auto permits only confirmed LIVE orders where supported.
                Full auto permits automated LIVE orders only after all other broker and risk checks pass.
                Existing positions can still be managed or closed.
              </p>

              <div className="workspace-form-section mt-4" style={{ display: "grid", gap: "0.75rem", maxWidth: "480px" }}>
                <label className="input-label" htmlFor="allowed-trading-mode">
                  Allowed LIVE trading mode
                </label>
                <select
                  id="allowed-trading-mode"
                  className="input"
                  value={effectiveMode}
                  disabled={savingMode}
                  onChange={(e) => {
                    setSelectedMode(e.target.value as "PAPER_ONLY" | "SEMI_AUTO" | "FULL_AUTO");
                    setSaveMessage(null);
                  }}
                >
                  <option value="PAPER_ONLY">Paper only (PAPER_ONLY)</option>
                  <option value="SEMI_AUTO">Semi-auto (SEMI_AUTO)</option>
                  <option value="FULL_AUTO">Full auto (FULL_AUTO)</option>
                </select>

                <label style={{ display: "flex", gap: "0.5rem", alignItems: "flex-start" }}>
                  <input
                    type="checkbox"
                    checked={effectiveAck}
                    disabled={savingMode}
                    onChange={(e) => setAckAccepted(e.target.checked)}
                  />
                  <span className="text-sm">
                    I acknowledge automated trading risks and authorize the selected LIVE trading permission for my account.
                  </span>
                </label>

                {saveMessage && <Alert variant={saveMessage.variant}>{saveMessage.text}</Alert>}

                <div>
                  <button
                    type="button"
                    className="btn btn--primary"
                    disabled={savingMode}
                    onClick={() => void saveTradingMode()}
                  >
                    {savingMode ? "Saving…" : "Save trading mode"}
                  </button>
                </div>
              </div>
            </Card>

            <section
              className="workspace-stat-grid"
              aria-label="Automatic protection limits"
            >
              <Card title="Daily loss protection">
                <div className="workspace-metric">
                  <span className="workspace-metric__value">
                    {profile.maxDailyLossPercent}%
                  </span>
                  <span className="workspace-metric__hint">
                    New exposure is blocked when the daily protection threshold
                    is reached.
                  </span>
                </div>
              </Card>
              <Card title="Drawdown protection">
                <div className="workspace-metric">
                  <span className="workspace-metric__value">
                    {profile.maxDrawdownPercent}%
                  </span>
                  <span className="workspace-metric__hint">
                    The engine suspends automation when the account drawdown
                    threshold is reached.
                  </span>
                </div>
              </Card>
              <Card title="Concurrent positions">
                <div className="workspace-metric">
                  <span className="workspace-metric__value">Unlimited</span>
                  <span className="workspace-metric__hint">
                    The AI cannot exceed the server-managed open-position limit.
                  </span>
                </div>
              </Card>
              <Card title="Daily trade count">
                <div className="workspace-metric">
                  <span className="workspace-metric__value">AI-driven</span>
                  <span className="workspace-metric__hint">
                    No fixed trades-per-day cap. Every qualified opportunity can
                    be considered while the protections above remain active.
                  </span>
                </div>
              </Card>
            </section>

            <Card
              title="What you control"
              subtitle="The complex trading configuration stays with the AI and server-side risk engine."
            >
              <div className="workspace-grid-3">
                <div className="workspace-form-section">
                  <strong>1. Connect broker</strong>
                  <span className="muted text-sm">
                    Choose the broker account the AI is allowed to use.
                  </span>
                </div>
                <div className="workspace-form-section">
                  <strong>2. Allocate capital</strong>
                  <span className="muted text-sm">
                    Set the maximum account capital available to the AI.
                  </span>
                </div>
                <div className="workspace-form-section">
                  <strong>3. AI automation</strong>
                  <span className="muted text-sm">
                    Start or stop AI Trading. The engine handles strategy and
                    risk checks.
                  </span>
                </div>
              </div>
              <div
                className="workspace-actions mt-4"
                style={{ display: "flex", gap: "0.75rem", flexWrap: "wrap" }}
              >
                <Link href="/onboarding/broker" className="btn btn--secondary">
                  Broker Account
                </Link>
                <Link href="/trade" prefetch={false} className="btn btn--primary">
                  Open AI Trading
                </Link>
                <Link
                  href="/settings/advanced-ai"
                  className="btn btn--secondary"
                >
                  Advanced AI Controls
                </Link>
              </div>
            </Card>
          </>
        ) : null}
      </main>
    </DashboardShell>
  );
}
