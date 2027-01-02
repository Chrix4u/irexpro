import type {
  ApiError,
  AuthActionResponse,
  AuthTokens,
  AuthUser,
  BrokerConnectionView,
  BrokerTestResult,
  CreateBrokerConnectionRequest,
  DirectMt5PairingView,
  DirectMt5ConnectorHostMode,
  DirectMt5ConnectionHealthView,
  DirectMt5RevokeResult,
  HostedMt5ProvisioningView,
  ForgotPasswordRequest,
  ForgotPasswordResponse,
  HealthResponse,
  Invoice,
  LoginRequest,
  LogoutResponse,
  MfaSetupResponse,
  OnboardingStatus,
  PaymentProviderInfo,
  PaymentTransaction,
  RefreshRequest,
  RegisterRequest,
  ResetPasswordRequest,
  ResetPasswordResponse,
  AccountAppealAdminView,
  AccountAppealListResponse,
  AccountAppealStatus,
  AdminAccountStatusView,
  ResolveAccountAppealRequest,
  SubmitAccountAppealRequest,
  SubmitAccountAppealResponse,
  UpdateAccountStatusRequest,
  RiskProfile,
  SupportedBroker,
  BrokerRegistryCatalog,
  BrokerOAuthChannel,
  BrokerOAuthStartResult,
  BrokerOAuthAccountsResult,
  CompleteBrokerOAuthRequest,
  ExchangeBrokerOAuthHandoffRequest,
  LinkBrokerOAuthRequest,
  UpdateMyProfileRequest,
  UpdateRiskProfileRequest,
  ChangePasswordRequest,
  MyProfileView,
  SecurityEventListResponse,
} from "@irexpro/types";
import type {
  ActiveTradingSessionResponse,
  AiAutomationRuntimeStatusView,
  AiPositionCloseResultView,
  ChangeTradingSessionModeRequest,
  ChangeTradingSessionModeResponse,
  ConfirmExecutionConfirmationResponse,
  PendingExecutionConfirmationsResponse,
  StartTradingSessionRequest,
  StartTradingSessionResponse,
  StopTradingSessionResponse,
  TradingSessionView,
  SetUserCapitalAllocationRequest,
  TradeExecutionView,
  UserCapitalAllocationView,
} from "@irexpro/types/execution";
import type {
  EngineListView,
  EngineStatusResponse,
  EngineUpsertRequest,
  EnginePerformanceResponse,
} from "@irexpro/types/engines";

/**
 * Options for the shared API client.
 *
 * `baseUrl` is the FULL API base URL (e.g. "https://irexpro.lightworldtech.com/api/v1"
 * or "http://127.0.0.1:3010/api/v1"). It MUST be supplied by each app from its
 * own env config — the shared client NEVER hardcodes localhost or any domain.
 *
 * `getAccessToken` is an optional getter used to attach the `Authorization:
 * Bearer <token>` header to authenticated requests. Each app supplies its own
 * token-storage strategy (in-memory for web/admin production, secure storage
 * for mobile). The shared client never reads env directly and never stores
 * tokens itself.
 *
 * The backend is token-based (NOT httpOnly-cookie-based): /auth/login and
 * /auth/register return `{ accessToken, refreshToken }` in the JSON body. The
 * app is responsible for storing these securely and passing the access token
 * back via `getAccessToken`. `includeCredentials` is kept for same-origin
 * cookie scenarios but is not the primary auth mechanism.
 */
export interface AdvancedAiStepUpRequest {
  password: string;
  mfaCode?: string;
  riskAcknowledged: true;
}

export interface AdvancedAiStepUpResponse {
  stepUpToken: string;
  expiresInSeconds: number;
  mfaRequired: boolean;
}

export interface AdvancedAiControlsResponse {
  controls: {
    executionConfidenceFloor: number;
    executionConfidenceMin: number;
    executionConfidenceMax: number;
    qualifiedMinimumConfidence: number;
    appliesTo: "ALL_EXECUTION_MODES";
    revision: number;
  };
  modelQualification: {
    modelVersion: string | null;
    passed: boolean;
    thresholds: Record<string, number>;
    observed: Record<string, number>;
    checks: Record<string, boolean>;
    editable: false;
  } | null;
}

export interface CreateApiClientOptions {
  baseUrl: string;
  includeCredentials?: boolean;
  /** Optional token getter — used to attach Authorization: Bearer <token>. */
  getAccessToken?: () => string | null | undefined;
  /**
   * Browser/session recovery hook. Called once when an authenticated request
   * receives 401. Implementations should refresh/rotate credentials and update
   * the token source used by getAccessToken. Return true only when retrying the
   * original request is safe.
   */
  recoverUnauthorized?: () => Promise<boolean>;
}

export interface ApiClient {
  readonly baseUrl: string;

  // Health
  health(): Promise<HealthResponse>;

  // Auth — matches the verified backend (apps/api/src/modules/auth/auth.controller.ts)
  /** POST /auth/register → { accessToken, refreshToken } */
  register(body: RegisterRequest): Promise<AuthTokens>;
  /** POST /auth/login → { accessToken, refreshToken }; optional mfaCode when enabled. */
  login(body: LoginRequest): Promise<AuthTokens>;
  /**
   * POST /auth/refresh → { accessToken, refreshToken }
   * Sprint 25 hybrid: if refreshToken is provided (mobile), it goes in the JSON
   * body. If omitted (web/admin), the request relies on the httpOnly refresh
   * cookie sent automatically via credentials:'include'.
   */
  refresh(refreshToken?: string): Promise<AuthTokens>;
  /** POST /auth/logout (requires Authorization: Bearer) → { message } */
  logout(): Promise<LogoutResponse>;
  /** GET /auth/me (requires Authorization: Bearer) → current user */
  me(): Promise<AuthUser>;
  /** Begin TOTP enrollment after current-password re-authentication. Returned secret/URI must remain memory-only. */
  beginMfaSetup(password: string): Promise<MfaSetupResponse>;
  /** Verify a six-digit TOTP and enable MFA. Existing sessions are revoked. */
  enableMfa(code: string): Promise<AuthActionResponse>;
  /** Disable MFA with current password + six-digit TOTP. Existing sessions are revoked. */
  disableMfa(code: string, password: string): Promise<AuthActionResponse>;
  /** Send a single-use email verification link for the current account. */
  requestEmailVerification(): Promise<AuthActionResponse>;
  /** Public confirmation of a single-use email verification token. */
  confirmEmailVerification(token: string): Promise<AuthActionResponse>;
  /** Send a single-use phone verification code for the current account. */
  requestPhoneVerification(): Promise<AuthActionResponse>;
  /** Confirm the current account's six-digit phone verification code. */
  confirmPhoneVerification(code: string): Promise<AuthActionResponse>;

  // ── Sprint 28: Password reset ────────────────────────────────────────────
  /** POST /auth/forgot-password → always returns a generic message (no account enumeration). */
  forgotPassword(body: ForgotPasswordRequest): Promise<ForgotPasswordResponse>;
  /** POST /auth/reset-password → reset password using token (email) or code (phone). */
  resetPassword(body: ResetPasswordRequest): Promise<ResetPasswordResponse>;

  // ── Sprint 43: Account governance ───────────────────────────────────────
  /** Public, generic-response account-access appeal request. */
  submitAccountAppeal(
    body: SubmitAccountAppealRequest,
  ): Promise<SubmitAccountAppealResponse>;
  /** Admin-only appeal queue with bounded, server-authoritative pagination. */
  listAccountAppeals(query?: {
    status?: AccountAppealStatus;
    page?: number;
    limit?: number;
  }): Promise<AccountAppealListResponse>;
  /** Admin-only review decision. */
  resolveAccountAppeal(
    appealId: string,
    body: ResolveAccountAppealRequest,
  ): Promise<AccountAppealAdminView>;
  /** Admin-only account-access action. */
  updateAccountStatus(
    userId: string,
    body: UpdateAccountStatusRequest,
  ): Promise<AdminAccountStatusView>;

  // ── Sprint 55: Account security center ──────────────────────────────────
  /**
   * POST /auth/change-password (requires Authorization: Bearer) → { message }.
   * Current-password re-auth; success revokes ALL sessions and retires pending
   * MFA enrollment. Both fields are secrets — never log, persist, or cache them.
   */
  changePassword(body: ChangePasswordRequest): Promise<AuthActionResponse>;
  /** Re-authenticate and accept the warning before Advanced AI Controls. */
  stepUpAdvancedAiControls(
    body: AdvancedAiStepUpRequest,
  ): Promise<AdvancedAiStepUpResponse>;
  /**
   * POST /auth/sessions/revoke-others (requires Authorization: Bearer) →
   * { accessToken, refreshToken }. Revokes every session except the caller's
   * and returns a fresh token pair for the caller (body transport; browsers use
   * the cookie-transport facade in ./browser-auth).
   */
  revokeOtherSessions(): Promise<AuthTokens>;
  /**
   * GET /auth/security-events (requires Authorization: Bearer) →
   * { events, hasMore }. Privacy-safe projection of the caller's security
   * audit trail, newest first. Omitted query params fall back to the server
   * defaults (limit 20, offset 0).
   */
  listSecurityEvents(query?: {
    limit?: number;
    offset?: number;
  }): Promise<SecurityEventListResponse>;

  // ── Sprint 29: Users / onboarding / risk / broker ─────────────────────────
  /** GET /users/me → current user profile view (privacy-safe projection). */
  getMyProfile(): Promise<MyProfileView>;
  /** PATCH /users/me → update profile fields (incl. optional dateOfBirth) → updated view. */
  updateMyProfile(body: UpdateMyProfileRequest): Promise<MyProfileView>;
  /** GET /users/me/onboarding-status → onboarding checklist status. */
  getOnboardingStatus(): Promise<OnboardingStatus>;
  /** GET /risk/profile → user risk profile (auto-created with defaults). */
  getRiskProfile(): Promise<RiskProfile>;
  /** PATCH /risk/profile → update risk profile + risk acknowledgement. */
  updateRiskProfile(body: UpdateRiskProfileRequest): Promise<RiskProfile>;
  /** Step-up protected Advanced AI Controls and active-model qualification evidence. */
  getAdvancedAiControls(
    stepUpToken: string,
  ): Promise<AdvancedAiControlsResponse>;
  /** Update the LIVE-promotable execution confidence preference. */
  updateAdvancedAiControls(
    stepUpToken: string,
    body: { executionConfidenceFloor: number },
  ): Promise<AdvancedAiControlsResponse>;
  /** GET /broker/connections/supported → list of supported brokers. */
  listSupportedBrokers(): Promise<SupportedBroker[]>;
  /** GET /broker/connections → user's broker connections (no credentials). */
  listBrokerConnections(): Promise<BrokerConnectionView[]>;
  /** GET /broker/registry → server-authoritative catalog (Directive §AU). */
  listBrokerRegistry(): Promise<BrokerRegistryCatalog>;
  /**
   * POST /broker/connections/oauth/authorize → consent URL + flowId
   * (external browser). `channel: 'mobile'` claims a server-assigned HTTPS
   * callback slot so the provider code is exchanged by the SERVER — the app
   * only ever receives a one-time handoff token (architect finding 4). Web
   * callers may keep calling startBrokerOAuth(brokerId).
   */
  startBrokerOAuth(
    brokerId: string,
    options?: { channel?: BrokerOAuthChannel },
  ): Promise<BrokerOAuthStartResult>;
  /** POST /broker/connections/oauth/complete → discovered cTID accounts (no tokens). */
  completeBrokerOAuth(
    body: CompleteBrokerOAuthRequest,
  ): Promise<BrokerOAuthAccountsResult>;
  /**
   * POST /broker/connections/oauth/handoff → discovered cTID accounts via the
   * one-time deep-link handoff token (no provider token material ever).
   */
  exchangeBrokerOAuthHandoff(
    body: ExchangeBrokerOAuthHandoffRequest,
  ): Promise<BrokerOAuthAccountsResult>;
  /** POST /broker/connections/oauth/link → link a discovered account (encrypted server-side). */
  linkBrokerOAuth(body: LinkBrokerOAuthRequest): Promise<BrokerConnectionView>;
  /** POST /broker/connections → create a new broker connection (encrypts credentials). */
  createBrokerConnection(
    body: CreateBrokerConnectionRequest,
  ): Promise<BrokerConnectionView>;
  /** Provision an owned DEMO Direct MT5 connection on iRexPro execution infrastructure. */
  provisionHostedMt5(brokerConnectionId: string): Promise<HostedMt5ProvisioningView>;
  /** Generate a short-lived pairing code for an owned DEMO MT5 BrokerConnection. */
  createDirectMt5Pairing(
    brokerConnectionId: string,
    hostMode?: DirectMt5ConnectorHostMode,
  ): Promise<DirectMt5PairingView>;
  /** Read the authenticated owner's Direct MT5 connector health. */
  getDirectMt5ConnectionHealth(
    brokerConnectionId: string,
  ): Promise<DirectMt5ConnectionHealthView>;
  /** Revoke the Direct MT5 connector bound to this BrokerConnection. */
  revokeDirectMt5Connector(
    brokerConnectionId: string,
  ): Promise<DirectMt5RevokeResult>;
  /** POST /broker/connections/test → test credentials without saving (returns success/error). */
  testBrokerCredentials(
    body: CreateBrokerConnectionRequest,
  ): Promise<BrokerTestResult>;
  /** POST /broker/connections/:id/connect → connect (set status to CONNECTED). */
  connectBroker(connectionId: string): Promise<BrokerConnectionView>;
  /** POST /broker/connections/:id/disconnect → disconnect. */
  disconnectBroker(connectionId: string): Promise<void>;

  // ── AI capital allocation ───────────────────────────────────────────────
  /** GET /execution/capital-allocation?brokerConnectionId=... → explicit user allocation. */
  getCapitalAllocation(
    brokerConnectionId: string,
  ): Promise<UserCapitalAllocationView>;
  /** POST /execution/capital-allocation → persist explicit allocation for the exact broker account. */
  setCapitalAllocation(
    body: SetUserCapitalAllocationRequest,
  ): Promise<UserCapitalAllocationView>;
  /** POST /execution/positions/:tradeId/close → request risk-reducing closure of one owned open position. */
  closePosition(tradeId: string): Promise<TradeExecutionView>;
  /** POST /execution/positions/close-all → request closure of all provably AI-opened positions. */
  closeAllAiPositions(): Promise<AiPositionCloseResultView[]>;

  // ── Sprint 56 correction round 5: execution authority (issues #295/#298) ──
  /**
   * GET /trading/sessions/active → 200 `{ session }` — the authoritative
   * execution target (executionMode is durable session state, NEVER inferred
   * from connection.accountType; `session` is null when none is active).
   */
  getActiveTradingSession(): Promise<ActiveTradingSessionResponse>;
  /** GET /trading/sessions/:id/automation-status → server-authoritative AI runtime. */
  getAutomationRuntimeStatus(
    sessionId: string,
  ): Promise<AiAutomationRuntimeStatusView>;
  /** POST /trading/sessions/start → 201 `{ session }` (body binds the exact
   *  brokerConnectionId + executionMode; server-validated fail-closed). */
  startTradingSession(
    body: StartTradingSessionRequest,
  ): Promise<StartTradingSessionResponse>;
  /**
   * POST /trading/sessions/:id/stop → stop new AI exposure first, then request
   * closure of AI-opened positions and return the server-authoritative summary.
   */
  stopTradingSession(sessionId: string): Promise<StopTradingSessionResponse>;
  /** POST /trading/sessions/:id/pause → pause ONE account's session only. */
  pauseTradingSession(sessionId: string): Promise<TradingSessionView>;
  /** POST /trading/sessions/:id/resume → resume ONE account's paused session. */
  resumeTradingSession(sessionId: string): Promise<TradingSessionView>;
  /**
   * POST /trading/sessions/:id/mode → 200 `{ session }` — audited mode change
   * that bumps `authorityGeneration` (outstanding SEMI_AUTO confirmations
   * bound to the old generation are invalidated server-side, never revived).
   * The returned session is the authoritative new state.
   */
  changeTradingSessionMode(
    sessionId: string,
    body: ChangeTradingSessionModeRequest,
  ): Promise<ChangeTradingSessionModeResponse>;
  /**
   * GET /execution/confirmations/pending → `{ confirmations }` — the
   * SEMI_AUTO one-time confirmations queued by the SERVER. The client never
   * fabricates approval state; it only lists what the server reports.
   */
  listPendingExecutionConfirmations(): Promise<PendingExecutionConfirmationsResponse>;
  /**
   * POST /execution/confirmations/:id/confirm → 200 `{ status: 'CONSUMED' }` —
   * the SERVER-consumed authority result (one-time use). Expired, already
   * consumed, revoked, or mismatched-generation confirmations fail with a
   * 409-style typed error the caller must surface (never a local success).
   */
  confirmExecutionConfirmation(
    confirmationId: string,
  ): Promise<ConfirmExecutionConfirmationResponse>;

  // ── Multi-engine trading runtime (assignment §10/§11; read + preference writes only) ──
  /** GET /trading/engines — descriptors + per-account-type configs. */
  listTradingEngines(): Promise<EngineListView>;
  /** GET /trading/engines/status?accountType=DEMO|LIVE — effective runtime status. */
  getTradingEnginesStatus(accountType: 'DEMO' | 'LIVE'): Promise<EngineStatusResponse>;
  /** PUT /trading/engines — upsert one engine's user preference (never execution authority). */
  updateTradingEngineConfig(request: EngineUpsertRequest): Promise<{ ok: true; enabled: boolean; config: unknown; revision: number }>;
  /** GET /trading/engines/performance — per-strategy performance report. */
  getTradingEnginesPerformance(accountType?: 'DEMO' | 'LIVE'): Promise<EnginePerformanceResponse>;

  // Payments
  listProviders(): Promise<PaymentProviderInfo[]>;
  getInvoice(invoiceId: string): Promise<Invoice>;
  getTransactionStatus(transactionId: string): Promise<PaymentTransaction>;

  /** Low-level fetch for app-specific endpoints. */
  request<T>(path: string, init?: RequestInit): Promise<T>;
}

export class ApiClientError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
    public readonly raw?: unknown,
  ) {
    super(message);
    this.name = "ApiClientError";
  }
}

/**
 * Create a typed API client bound to a base URL.
 *
 * The caller is responsible for reading the base URL from the correct env var
 * for its platform:
 *   - Next.js web/admin: process.env.NEXT_PUBLIC_API_BASE_URL
 *   - Expo mobile:       process.env.EXPO_PUBLIC_API_BASE_URL
 *
 * The shared client itself never reads env directly, so it stays
 * platform-agnostic and never hardcodes a URL.
 */
export function createApiClient(options: CreateApiClientOptions): ApiClient {
  const {
    baseUrl,
    includeCredentials = false,
    getAccessToken,
    recoverUnauthorized,
  } = options;
  let unauthorizedRecovery: Promise<boolean> | null = null;

  if (!baseUrl) {
    throw new Error(
      "ApiClient: baseUrl is required. Pass the API base URL from your app env config.",
    );
  }

  async function request<T>(
    path: string,
    init?: RequestInit,
    hasRetriedAfterUnauthorized = false,
  ): Promise<T> {
    const url = `${baseUrl}${path}`;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
      ...((init?.headers as Record<string, string>) ?? {}),
    };

    const token = getAccessToken?.();
    if (token && !headers["Authorization"]) {
      headers["Authorization"] = `Bearer ${token}`;
    }

    const method = (init?.method ?? "GET").toUpperCase();
    const cache =
      init?.cache ??
      (method === "GET" || method === "HEAD" ? "no-store" : undefined);

    let res: Response;
    try {
      res = await fetch(url, {
        ...init,
        ...(cache ? { cache } : {}),
        headers,
        credentials: includeCredentials ? "include" : "same-origin",
      });
    } catch (err) {
      throw new ApiClientError(
        0,
        `Network error contacting API: ${(err as Error).message}`,
      );
    }

    const mayRecover =
      res.status === 401 &&
      !hasRetriedAfterUnauthorized &&
      Boolean(recoverUnauthorized) &&
      !path.startsWith("/auth/refresh") &&
      !path.startsWith("/auth/login") &&
      !path.startsWith("/auth/register");

    if (mayRecover) {
      unauthorizedRecovery ??= recoverUnauthorized!().finally(() => {
        unauthorizedRecovery = null;
      });
      const recovered = await unauthorizedRecovery;
      if (recovered) {
        return request<T>(path, init, true);
      }
    }

    if (!res.ok) {
      let body: ApiError | null = null;
      try {
        body = (await res.json()) as ApiError;
      } catch {
        /* non-JSON error */
      }
      throw new ApiClientError(
        res.status,
        body?.message ?? res.statusText,
        body,
      );
    }

    if (res.status === 204) {
      return undefined as T;
    }
    return (await res.json()) as T;
  }

  return {
    baseUrl,

    health: () => request<HealthResponse>("/health"),

    register: (body) =>
      request<AuthTokens>("/auth/register", {
        method: "POST",
        body: JSON.stringify(body),
      }),

    login: (body) =>
      request<AuthTokens>("/auth/login", {
        method: "POST",
        body: JSON.stringify(body),
      }),

    refresh: (refreshToken?: string) =>
      request<AuthTokens>("/auth/refresh", {
        method: "POST",
        // Sprint 25: if refreshToken is provided (mobile), send it in the body.
        // If omitted (web/admin), send '{}' as the body — the httpOnly cookie
        // is sent automatically via credentials:'include' set in request().
        // Hotfix: send '{}' instead of undefined. With Content-Type:
        // application/json set, an undefined body can cause some NestJS
        // ValidationPipe configurations to fail body parsing. Sending '{}'
        // guarantees a parseable JSON body (RefreshTokenDto.refreshToken is
        // @IsOptional, so '{}' is valid) and lets the controller fall back to
        // the cookie.
        body: refreshToken
          ? JSON.stringify({ refreshToken } satisfies RefreshRequest)
          : JSON.stringify({}),
      }),

    logout: () => request<LogoutResponse>("/auth/logout", { method: "POST" }),

    me: () => request<AuthUser>("/auth/me"),

    // Multi-engine trading runtime
    listTradingEngines: () => request<EngineListView>("/trading/engines"),
    getTradingEnginesStatus: (accountType: 'DEMO' | 'LIVE') =>
      request<EngineStatusResponse>(
        `/trading/engines/status?accountType=${encodeURIComponent(accountType)}`,
      ),
    updateTradingEngineConfig: (body: EngineUpsertRequest) =>
      request<{ ok: true; enabled: boolean; config: unknown; revision: number }>(
        "/trading/engines",
        { method: "PUT", body: JSON.stringify(body) },
      ),
    getTradingEnginesPerformance: (accountType?: 'DEMO' | 'LIVE') =>
      request<EnginePerformanceResponse>(
        `/trading/engines/performance${accountType ? `?accountType=${encodeURIComponent(accountType)}` : ''}`,
      ),

    beginMfaSetup: (password) =>
      request<MfaSetupResponse>("/auth/mfa/setup", {
        method: "POST",
        body: JSON.stringify({ password }),
      }),

    enableMfa: (code) =>
      request<AuthActionResponse>("/auth/mfa/enable", {
        method: "POST",
        body: JSON.stringify({ code }),
      }),

    disableMfa: (code, password) =>
      request<AuthActionResponse>("/auth/mfa/disable", {
        method: "POST",
        body: JSON.stringify({ code, password }),
      }),

    requestEmailVerification: () =>
      request<AuthActionResponse>("/auth/verification/email/request", {
        method: "POST",
      }),

    confirmEmailVerification: (token) =>
      request<AuthActionResponse>("/auth/verification/email/confirm", {
        method: "POST",
        body: JSON.stringify({ token }),
      }),

    requestPhoneVerification: () =>
      request<AuthActionResponse>("/auth/verification/phone/request", {
        method: "POST",
      }),

    confirmPhoneVerification: (code) =>
      request<AuthActionResponse>("/auth/verification/phone/confirm", {
        method: "POST",
        body: JSON.stringify({ code }),
      }),

    // Sprint 28: password reset
    forgotPassword: (body) =>
      request<ForgotPasswordResponse>("/auth/forgot-password", {
        method: "POST",
        body: JSON.stringify(body),
      }),

    resetPassword: (body) =>
      request<ResetPasswordResponse>("/auth/reset-password", {
        method: "POST",
        body: JSON.stringify(body),
      }),

    // Sprint 43: account governance
    submitAccountAppeal: (body) =>
      request<SubmitAccountAppealResponse>("/account-appeals", {
        method: "POST",
        body: JSON.stringify(body),
      }),

    listAccountAppeals: (query) => {
      const params = new URLSearchParams();
      if (query?.status !== undefined) params.set("status", query.status);
      if (query?.page !== undefined) params.set("page", String(query.page));
      if (query?.limit !== undefined) params.set("limit", String(query.limit));
      const search = params.toString();
      return request<AccountAppealListResponse>(
        search ? `/admin/account-appeals?${search}` : "/admin/account-appeals",
      );
    },

    resolveAccountAppeal: (appealId, body) =>
      request<AccountAppealAdminView>(
        `/admin/account-appeals/${encodeURIComponent(appealId)}/resolve`,
        {
          method: "POST",
          body: JSON.stringify(body),
        },
      ),

    updateAccountStatus: (userId, body) =>
      request<AdminAccountStatusView>(
        `/admin/users/${encodeURIComponent(userId)}/account-status`,
        {
          method: "PATCH",
          body: JSON.stringify(body),
        },
      ),

    // Sprint 55: account security center
    changePassword: (body) =>
      request<AuthActionResponse>("/auth/change-password", {
        method: "POST",
        body: JSON.stringify(body),
      }),

    stepUpAdvancedAiControls: (body) =>
      request<AdvancedAiStepUpResponse>("/auth/step-up/advanced-ai-controls", {
        method: "POST",
        body: JSON.stringify(body),
      }),

    revokeOtherSessions: () =>
      request<AuthTokens>("/auth/sessions/revoke-others", { method: "POST" }),

    listSecurityEvents: (query) => {
      // Mirror of the listAccountAppeals convention: build the query string
      // ONLY from provided params so absent ones are omitted entirely.
      const params = new URLSearchParams();
      if (query?.limit !== undefined) {
        params.set("limit", String(query.limit));
      }
      if (query?.offset !== undefined) {
        params.set("offset", String(query.offset));
      }
      const search = params.toString();
      return request<SecurityEventListResponse>(
        search ? `/auth/security-events?${search}` : "/auth/security-events",
      );
    },

    // Sprint 29: users / onboarding / risk / broker
    getMyProfile: () => request<MyProfileView>("/users/me"),

    updateMyProfile: (body) =>
      request<MyProfileView>("/users/me", {
        method: "PATCH",
        body: JSON.stringify(body),
      }),

    getOnboardingStatus: () =>
      request<OnboardingStatus>("/users/me/onboarding-status"),

    getRiskProfile: () => request<RiskProfile>("/risk/profile"),

    updateRiskProfile: (body) =>
      request<RiskProfile>("/risk/profile", {
        method: "PATCH",
        body: JSON.stringify(body),
      }),

    getAdvancedAiControls: (stepUpToken) =>
      request<AdvancedAiControlsResponse>(
        "/trading/sessions/advanced-controls",
        {
          headers: { "x-irexpro-step-up": stepUpToken },
        },
      ),

    updateAdvancedAiControls: (stepUpToken, body) =>
      request<AdvancedAiControlsResponse>(
        "/trading/sessions/advanced-controls",
        {
          method: "POST",
          headers: { "x-irexpro-step-up": stepUpToken },
          body: JSON.stringify(body),
        },
      ),

    listSupportedBrokers: () =>
      request<SupportedBroker[]>("/broker/connections/supported"),

    listBrokerConnections: () =>
      request<BrokerConnectionView[]>("/broker/connections"),

    listBrokerRegistry: () =>
      request<BrokerRegistryCatalog>("/broker/registry"),

    startBrokerOAuth: (brokerId, options) =>
      request<BrokerOAuthStartResult>("/broker/connections/oauth/authorize", {
        method: "POST",
        // Architect finding 4: the body carries only the broker id and the
        // optional channel — NO redirect URI. The server embeds its own
        // HTTPS callback slot in the authorization URL it returns; custom
        // app schemes are never registered as OAuth callbacks in production.
        body: JSON.stringify({
          brokerId,
          ...(options?.channel ? { channel: options.channel } : {}),
        }),
      }),

    completeBrokerOAuth: (body) =>
      request<BrokerOAuthAccountsResult>("/broker/connections/oauth/complete", {
        method: "POST",
        body: JSON.stringify(body),
      }),

    exchangeBrokerOAuthHandoff: (body) =>
      request<BrokerOAuthAccountsResult>("/broker/connections/oauth/handoff", {
        method: "POST",
        body: JSON.stringify(body),
      }),

    linkBrokerOAuth: (body) =>
      request<BrokerConnectionView>("/broker/connections/oauth/link", {
        method: "POST",
        body: JSON.stringify(body),
      }),

    createBrokerConnection: (body) =>
      request<BrokerConnectionView>("/broker/connections", {
        method: "POST",
        body: JSON.stringify(body),
      }),

    provisionHostedMt5: (brokerConnectionId) =>
      request<HostedMt5ProvisioningView>(
        `/broker/direct-mt5/hosted/${encodeURIComponent(brokerConnectionId)}/provision`,
        { method: "POST" },
      ),

    createDirectMt5Pairing: (brokerConnectionId, hostMode = "PERSONAL_PC") =>
      request<DirectMt5PairingView>("/broker/direct-mt5/pairings", {
        method: "POST",
        body: JSON.stringify({ brokerConnectionId, hostMode }),
      }),

    getDirectMt5ConnectionHealth: (brokerConnectionId) =>
      request<DirectMt5ConnectionHealthView>(
        `/broker/direct-mt5/pairings/${encodeURIComponent(brokerConnectionId)}/health`,
      ),

    revokeDirectMt5Connector: (brokerConnectionId) =>
      request<DirectMt5RevokeResult>(
        `/broker/direct-mt5/pairings/${encodeURIComponent(brokerConnectionId)}/revoke`,
        { method: "POST" },
      ),

    testBrokerCredentials: (body) =>
      request<BrokerTestResult>("/broker/connections/test", {
        method: "POST",
        body: JSON.stringify(body),
      }),

    connectBroker: (connectionId) =>
      request<BrokerConnectionView>(
        `/broker/connections/${connectionId}/connect`,
        {
          method: "POST",
        },
      ),

    disconnectBroker: (connectionId) =>
      request<void>(`/broker/connections/${connectionId}/disconnect`, {
        method: "POST",
      }),

    // Sprint 56 correction round 5: execution authority (#295/#298)
    getActiveTradingSession: () =>
      request<ActiveTradingSessionResponse>("/trading/sessions/active"),

    getAutomationRuntimeStatus: (sessionId) =>
      request<AiAutomationRuntimeStatusView>(
        `/trading/sessions/${encodeURIComponent(sessionId)}/automation-status`,
      ),

    startTradingSession: (body) =>
      request<StartTradingSessionResponse>("/trading/sessions/start", {
        method: "POST",
        body: JSON.stringify(body),
      }),

    stopTradingSession: (sessionId) =>
      request<StopTradingSessionResponse>(
        `/trading/sessions/${encodeURIComponent(sessionId)}/stop`,
        { method: "POST" },
      ),

    /** Pause ONE account's session; another account's session is untouched. */
    pauseTradingSession: (sessionId) =>
      request<TradingSessionView>(
        `/trading/sessions/${encodeURIComponent(sessionId)}/pause`,
        { method: "POST" },
      ),

    /** Resume ONE account's paused session; pre-pause authority is never revived. */
    resumeTradingSession: (sessionId) =>
      request<TradingSessionView>(
        `/trading/sessions/${encodeURIComponent(sessionId)}/resume`,
        { method: "POST" },
      ),

    changeTradingSessionMode: (sessionId, body) =>
      request<ChangeTradingSessionModeResponse>(
        `/trading/sessions/${encodeURIComponent(sessionId)}/mode`,
        {
          method: "POST",
          body: JSON.stringify(body),
        },
      ),

    getCapitalAllocation: (brokerConnectionId) =>
      request<UserCapitalAllocationView>(
        `/execution/capital-allocation?brokerConnectionId=${encodeURIComponent(brokerConnectionId)}`,
      ),

    setCapitalAllocation: (body) =>
      request<UserCapitalAllocationView>("/execution/capital-allocation", {
        method: "POST",
        body: JSON.stringify(body),
      }),

    closePosition: (tradeId) =>
      request<TradeExecutionView>(
        `/execution/positions/${encodeURIComponent(tradeId)}/close`,
        {
          method: "POST",
          body: JSON.stringify({}),
        },
      ),

    closeAllAiPositions: () =>
      request<AiPositionCloseResultView[]>("/execution/positions/close-all", {
        method: "POST",
        body: JSON.stringify({}),
      }),

    listPendingExecutionConfirmations: () =>
      request<PendingExecutionConfirmationsResponse>(
        "/execution/confirmations/pending",
      ),

    confirmExecutionConfirmation: (confirmationId) =>
      request<ConfirmExecutionConfirmationResponse>(
        `/execution/confirmations/${encodeURIComponent(confirmationId)}/confirm`,
        {
          method: "POST",
        },
      ),

    listProviders: () => request<PaymentProviderInfo[]>("/payments/providers"),

    getInvoice: (invoiceId) =>
      request<Invoice>(`/payments/invoices/${invoiceId}`),

    getTransactionStatus: (transactionId) =>
      request<PaymentTransaction>(
        `/payments/transactions/${transactionId}/status`,
      ),

    request,
  };
}
