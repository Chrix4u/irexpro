export interface GuideTopic {
  id: string;
  category: 'Getting started' | 'AI Trading' | 'Account & reports';
  title: string;
  intro: string;
  sections: readonly { title: string; items: readonly string[]; numbered?: boolean }[];
  links: readonly { label: string; href: string }[];
}

export const GUIDE_TOPICS: readonly GuideTopic[] = [
  {
    id: 'your-account',
    category: 'Getting started',
    title: 'Create and verify your account',
    intro: 'Your iRexPro account and your broker account are separate. Create your platform account first, then complete the onboarding checklist before connecting a broker.',
    sections: [
      { title: 'Register and sign in', numbered: true, items: [
        'Choose Create account. Enter your name, country and email address or phone number (at least one is required). Enter the phone number after the selected country calling code; do not repeat that code.',
        'Choose a password of at least eight characters that includes uppercase and lowercase letters, a number and a special character. Use Remember me only on a device you trust.',
        'Sign in with your registered contact and password. If you use multi-factor authentication (MFA), enter the current code from your authenticator.',
        'In Dashboard, open the onboarding checklist. Complete Trader Profile, eligibility disclosures and broker connection. The checklist reports what the server still needs; do not assume a green broker connection means you are authorized to trade.',
      ]},
      { title: 'Identity and contact verification', items: [
        'My Profile contains identity details, date of birth, country, timezone, preferred currency and experience level. Choose accurate details. Changing date of birth invalidates a previous identity (KYC) approval and requires a new review.',
        'Security contains Email verification and Phone verification. Request and enter the verification code or follow the link shown for your registered contact; availability depends on the configured delivery service.',
        'Eligibility & disclosures checks age, jurisdiction, identity and mandatory risk acknowledgements. Read each disclosure before accepting it. An authorized reviewer must approve identity where required. You cannot self-approve KYC.',
      ]},
    ],
    links: [{label:'Create account',href:'/register'}, {label:'Open onboarding checklist',href:'/dashboard'}, {label:'Open My Profile',href:'/profile'}, {label:'Open Security',href:'/security'}, {label:'Read eligibility disclosures',href:'/onboarding/eligibility'}],
  },
  {
    id: 'broker',
    category:'Getting started',
    title:'Connect a broker account',
    intro:'The broker holds the trading account. iRexPro uses a connected account to access permitted market information and route orders through its own risk checks.',
    sections:[
      {title:'Know the three account types',items:[
        'PAPER uses simulated funds in iRexPro. No real broker funds are placed at risk. This is the practice environment for learning the workflow.',
        'DEMO uses a supported broker’s practice account with virtual money. It can exercise broker order execution without using real funds.',
        'LIVE uses real funds at a broker. Losses are possible. A real broker connection alone does not authorize trading; all account eligibility, model, broker and risk checks still apply.',
      ]},
      {title:'Connect your practice or existing broker account',numbered:true,items:[
        'Open Broker Account. If you already have a cTrader account, select Connect existing account. Otherwise select Find a cTrader broker to browse official broker pages and open an account. Spotware develops cTrader; the broker holds your account.',
        'For Paper Broker, supply the simulated account ID requested by the form and create the connection. No broker password or API key is required.',
        'For a supported cTrader provider, use the authorization button, read the official cTrader consent page and select the correct account. Return to iRexPro, review the discovered accounts, and link the intended DEMO or LIVE account. Never paste a cTrader password into iRexPro.',
        'If you are new, compare the broker’s country eligibility, legal entity and fees, register on its official page, and choose cTrader as the platform. Start with a DEMO account. Return to iRexPro and choose your broker or Other cTrader broker; only use the official consent page. A broker’s cTrader support is not proof of iRexPro LIVE certification.',
        'In Existing connections, check the account name, type, connection status and trading authorization. Use the offered connection test/reconnect controls for that account. Do not delete an account as a way to clear exposure or settle trades.',
      ]},
    ],
    links:[{label:'Open Broker Account',href:'/onboarding/broker'}],
  },
  {
    id:'practice',
    category:'Getting started',
    title:'Start with a practice session',
    intro:'Learn how the interface behaves using PAPER or DEMO first. This walkthrough uses simulated values, not recommended real-money settings.',
    sections:[
      {title:'A practice walkthrough',numbered:true,items:[
        'Complete the Dashboard onboarding checklist and connect a PAPER or DEMO account. Confirm the badge says PAPER or DEMO, not LIVE.',
        'Open AI Trading and select Simple Mode. Select your practice broker in Broker account. Verify the selected account name and status before acting.',
        'In AI capital allocation, enter a simulated amount within your displayed practice equity and select Allocate. For example, if a practice account shows 1,000 virtual units, a 100-unit allocation illustrates a shared budget. This is only an example; use the server-approved amount for your practice account.',
        'Review Risk settings and the account notices. Keep protections enabled while learning how the system behaves. Review any unavailable status before proceeding.',
        'In the practice environment, choose Start AI Trading, read the confirmation, verify the broker and allocation, then confirm if you want the simulation or DEMO session to run. Observe status, recent AI activity and open positions. No qualifying trade is a valid result.',
        'To end this practice session, review the Stop confirmation. Stopping requests closure of AI-opened positions. Verify Open Positions and Recent Orders afterward; unresolved closure is not the same as a closed position.',
        'Open Reports from the practice account’s AI Trading view, check that the report scope matches that account, then filter the date range and inspect closed results. Use the report to learn how fees, gross and net profit and loss are displayed; a practice result does not predict LIVE outcomes.',
      ]},
    ],
    links:[{label:'Open AI Trading',href:'/trade'}],
  },
  {
    id:'sessions',
    category:'AI Trading',
    title:'Manage an AI trading session',
    intro:'A trading session binds automation to a particular selected broker account. Check its actual status and account type before every consequential action.',
    sections:[
      {title:'Account and automation controls',items:[
        'Simple Mode shows the essential account overview, controls, positions and history. Professional Mode adds performance, market and execution details. Switching the display does not change the trading strategy, risk settings or broker account.',
        'Broker account identifies the selected connection. DEMO and LIVE sessions are separately scoped. The dropdown can be locked during a running or paused session; do not treat the selection as permission to trade.',
        'AI capital allocation is the account-scoped capital available for AI activity. It is not a deposit, withdrawal or guarantee. Allocated is the saved budget; Committed is the portion reserved by tracked exposure; Available is the part remaining. Allocation changes may be locked while the session is running or paused.',
        'Start AI Trading requests a session only when the server confirms the selected account, allocation, eligibility, authorization and safety checks. Real-money LIVE confirmations disclose that the AI may automatically open and close positions.',
        'Stop Trading is consequential. Stopping requests closure of AI-opened positions on that session and first prevents new AI entries. It does not promise an immediate fill, particular exit price or closure of positions that cannot be attributed to that AI session. Check broker-confirmed statuses.',
        'Signing out, closing the app or switching a display is not the Stop Trading action. Review the session and positions through the controls rather than relying on leaving the screen.',
      ]},
      {title:'LIVE permissions',items:[
        'AI Protection / LIVE trading permission sets the maximum permitted real-money mode. Paper only blocks new LIVE orders; Semi-auto permits confirmed orders where supported; Full auto permits automated LIVE orders only after other gates pass. DEMO remains independent.',
        'An active saved permission is not a running session; a running session is not evidence an order was placed. Eligibility, provider certification, verified broker leverage, allocation and risk limits still apply.',
        'A paused or risk-protected session can block new AI entries even if an account is connected. Do not repeatedly restart or remove safety controls to force an entry.',
      ]},
    ],
    links:[{label:'Open AI Trading',href:'/trade'},{label:'Open AI Protection',href:'/onboarding/risk'}],
  },
  {
    id:'trading-screen',
    category:'AI Trading',
    title:'Read your AI Trading screen',
    intro:'The overview uses verified account and execution data. An unavailable figure means the application has not verified it; it is not a zero or prediction.',
    sections:[
      {title:'Simple Mode',items:[
        'Broker equity is the broker-reported account value including the effect of open positions. The account badge distinguishes PAPER, DEMO and LIVE.',
        'Combined net P&L (profit and loss) combines the selected account’s verified realized 24-hour results and current open positions only when compatible account data is available. It is not your balance or all-time profit.',
        'Realized net P&L is the result of settled closed trades in the displayed period after verified costs; Open net P&L is the currently marked result of open positions and can change. Position count includes unresolved exposure where indicated.',
        'Position feed Current, Checking or Delayed distinguishes fresh verified position data from unavailable or previously known values. Review the timestamp before relying on it.',
        'AI Trading Running indicates an active session, not a promise of continuous orders. Paused · Risk Limit, Paused · Broker and Status Unverified require attention. The latest evaluation can yield No qualifying trade, No new market data, Entry blocked, Error or Signal published; Signal published is not execution confirmation.',
      ]},
      {title:'Professional Mode and diagnostics',items:[
        'Trade Readiness combines available evidence and blockers. It is a decision-support indicator, not a probability of profit. Readiness details and Trading diagnostics explain why a new entry may not qualify.',
        'Market shows broker-provided candles, current quote, selected instrument and timeframe (M1 = one minute, M5 = five minutes, H1 = one hour). Chart movement alone does not authorize an order. Technical details and Market analysis show additional diagnostics.',
        'Recent Performance uses account-scoped historical trades and evidence. MFE (most favorable price movement), MAE (most adverse price movement), give-back and model diagnostics are analysis, not predicted results.',
        'Advanced model information shows Model policy (session) for the current session and Global policy diagnostics separately. The global preset and last scanner evaluation are not proof that a particular order has executed.',
        'When available, Adaptive Profit Guardian (APG) and Adaptive Trading Intelligence (ATI) panels show their actual reported mode and evidence. Research or shadow activity observes/tests behavior; it must not be interpreted as trade authority or proof of profit.',
      ]},
    ],
    links:[{label:'Open AI Trading',href:'/trade'}],
  },
  {
    id:'daily-loss',
    category:'AI Trading',
    title:'Risk settings and daily-loss protection',
    intro:'Risk settings show the saved mode for the selected account where supported. DEMO and LIVE settings are independently scoped; other server safeguards remain in force.',
    sections:[
      {title:'Daily-loss protection choices',items:[
        'Automatic Protection enforces the configured daily-loss threshold and pauses new entries when it is reached.',
        'Owner Decision lets the authenticated owner keep protection or explicitly confirm Reset & Resume for a verified eligible daily-loss pause. Resetting changes the protection measurement window; it does not erase trade history or guarantee that further entries pass the other checks.',
        'Disabled changes future application daily-loss checks only and does not resume an already paused session. Drawdown, broker requirements, permissions and other safety checks still apply. Disabling a loss guard can expose the account to further losses.',
      ]},
      {title:'Review or change a setting',numbered:true,items:[
        'On AI Trading verify the selected broker account and its type. Under Risk settings choose Edit next to Daily-loss protection.',
        'Read the available choices and select the desired mode. If changing it, review the account type and consequences, enter current password and authenticator code if enabled, acknowledge and select Save protection mode.',
        'Check the saved mode after the dialog closes. If protection is triggered, read the specific notice and its permitted actions. Keep Protection leaves new entries paused; Reset & Resume requires owner confirmation when available. A separate hard drawdown, broker or unauthorized suspension may not be eligible for daily-loss reset.',
        'If reset is offered, understand that continuing can increase losses. A reset is not a historical P&L adjustment, broker authorization or a new order. Existing protections and account-specific checks can still prevent new entries.',
      ]},
    ],
    links:[{label:'Open AI Trading',href:'/trade'}],
  },
  {
    id:'position-sizing',
    category:'AI Trading',
    title:'Lot sizing, margin and account limits',
    intro:'A lot is a broker-defined unit of position size. Margin is collateral reserved by the broker; leverage amplifies both gains and losses. A larger order is not necessarily better.',
    sections:[
      {title:'Know what sizing values mean',items:[
        'Maximum lots per order is a ceiling, not a promised trade size. Preferred lots is a preference, not a guaranteed minimum. Actual size still depends on signal, stop-loss distance, available capital and margin, exposure, costs, leverage and broker volume increments.',
        'Risk per trade is the estimated loss budget for a new order at its planned stop, not its margin. Actual stop execution can differ during market gaps and volatility. A stop-loss is a protective exit instruction, not a guaranteed price; take-profit is an intended exit at a target.',
        'Maximum concurrent positions includes open, pending and in-flight positions. A higher ceiling does not force the system to fill all positions. Concentrated currency exposure, insufficient margin or other risk checks may reduce or block additional orders.',
        'For illustration only, a proposed 0.10-lot order can be reduced to 0.02 lots or blocked if safe affordability is lower. A larger account does not automatically qualify a larger order. Never increase leverage or weaken risk settings just to make a particular trade pass.',
      ]},
      {title:'LIVE risk policy settings (where offered)',items:[
        'For supported LIVE accounts, the Risk settings row shows the authorized limits. Open Edit to see Maximum lots per order and maximum concurrent positions; Advanced settings includes per-trade and daily loss percentages, effective leverage, preferred lot size, and exposure reduction/block thresholds.',
        'Read the displayed ceilings. Reduction must be below blocking. If authorization is offered, review the exact changes, end trading sessions and ensure positions/orders are settled. Authorize & save settings applies confirmed limits to the next LIVE session only; it does not start trading.',
        'Save draft or Save proposal does not activate limits. When the screen says review is required, approval must be completed as indicated; refresh or restart is not a substitute. If broker leverage or account exposure is unavailable wait for verified readings.',
      ]},
    ],
    links:[{label:'Open AI Trading',href:'/trade'},{label:'Open Portfolio & Risk',href:'/portfolio'}],
  },
  {
    id:'reports',
    category:'Account & reports',
    title:'Positions, orders and reporting',
    intro:'A signal is a trading idea. An order is a request sent to a broker. A position is confirmed exposure; it remains open until the broker or authoritative ledger confirms closure.',
    sections:[
      {title:'Positions & Activity',items:[
        'Select the correct account. Open Positions displays instrument, buy/sell direction, size, entry/current price and reported P&L when available. Do not assume an empty or delayed feed means zero exposure.',
        'Recent Orders shows execution and reconciliation statuses. A pending or rejected order is not a filled position; settlement pending means financial or closure evidence is not yet complete. A position marked unresolved is not assumed closed.',
        'AI Activity and Execution Health may show user-wide audit evidence across linked accounts; read the scope shown on these cards rather than assuming they only reflect the selected broker.',
      ]},
      {title:'Generate a closed-trade report',numbered:true,items:[
        'Open Reports (Closed Trade History). A report opened from AI Trading may be scoped to that selected account. Verify the Selected broker account or All broker accounts badge; choose Show all broker accounts when you need the wider scope. Select a period (7 days, 30 days or From date and To date).',
        'Optionally filter instrument, buy/sell side, Gross P&L outcome and Close reason. Select Apply filters to refresh. Clear resets filters; All time requests all available history.',
        'Review the summary and Closed Trades. Gross P&L is before costs; net realized P&L incorporates verified costs. Pending or incomplete broker settlements may exclude a computed total. Gross and net winners can differ.',
        'Use page-size and pagination controls to inspect results, or Refresh for the latest account data. Start new reporting period, when offered for a selected account, changes the reporting start only; previous trades, broker balance, risk and billing remain unchanged. View full history / All time shows earlier records. Profit Protection Exit Quality opens the separate exit-quality report; research evidence is not an execution or profitability guarantee.',
      ]},
    ],
    links:[{label:'Open Positions & Activity',href:'/live-account'},{label:'Open Reports',href:'/trade/history'},{label:'Open Profit Protection reporting',href:'/trade/history/profit-protection'}],
  },
  {
    id:'portfolio',
    category:'Account & reports',
    title:'Portfolio and advanced controls',
    intro:'These screens give you a wider account and risk overview. They are available in the web workspace; native-app availability can differ.',
    sections:[
      {title:'Portfolio and Portfolio & Risk',items:[
        'Portfolio (Account Portfolio) groups verified linked broker accounts and their account values, positions and results. Account currencies and freshness matter; do not add values across currencies or assume incomplete figures are zero.',
        'Portfolio & Risk provides Risk Engine, Execution Capacity, Portfolio Freshness, Risk Policy and Recent Risk Vetoes. A risk veto is an intentional denial of an entry by a safety rule; read the reason instead of trying to override it.',
      ]},
      {title:'Advanced AI Controls',items:[
        'The page requires risk acknowledgement and re-authentication. It shows the active model qualification evidence and Execution confidence floor setting where available.',
        'Execution confidence is a model/scoring preference with a server-enforced qualified minimum, shared across DEMO, PAPER and LIVE. It is not a percentage chance of profit and cannot be set below the production floor. Leave it unchanged if you are unsure.',
        'Historical qualification and research studies explain how models were evaluated; they do not guarantee future returns or authorize a new strategy to trade.',
      ]},
    ],
    links:[{label:'Open Portfolio',href:'/trade/portfolio'},{label:'Open Portfolio & Risk',href:'/portfolio'},{label:'Open Advanced AI Controls',href:'/settings/advanced-ai'}],
  },
  {
    id:'fees',
    category:'Account & reports',
    title:'Fees and payments',
    intro:'The Fees & Payments page distinguishes practice fee simulations and real LIVE performance-fee invoices.',
    sections:[
      {title:'What the page shows',items:[
        'Only realized profit from closed LIVE trades enters the fee ledger. New realized profit is compared with its existing high-water mark: qualifying profit above that mark can generate a performance fee.',
        'The platform issues eligible fee invoices instead of automatically withdrawing funds from the broker. Review Outstanding invoices, Recent assessments and Payment history.',
        'PAPER / DEMO fee simulation exercises the formula using simulated records without real debt, invoices or payment transactions. Treat it as practice only.',
        'Use the secure checkout control only if offered for an issued invoice with an available production provider. A verified provider event confirms paid status. Do not assume an invoice is paid because the checkout opened or you returned from a payment screen.',
      ]},
    ],
    links:[{label:'Open Fees & Payments',href:'/payments'}],
  },
  {
    id:'troubleshooting',
    category:'Account & reports',
    title:'Security and troubleshooting',
    intro:'Use verified status and clear evidence before retrying operations. iRexPro never guarantees a profit; you are responsible for understanding the risk of real-money trading.',
    sections:[
      {title:'Secure your account',items:[
        'In Security, enable MFA using an authenticator if offered. Save recovery codes in a secure private place. Never give anyone your password, MFA code, recovery code or broker token.',
        'Use My Profile to change your password. A change revokes existing login sessions and requires signing in again. If forgotten, use Forgot password and follow the contact verification instructions shown.',
        'On phones use the More navigation menu to find Help & guides, Broker Account, Security, Reports and other pages. Use the web workspace if an advanced or report feature is unavailable in the native app.',
      ]},
      {title:'Common messages and what to do',items:[
        'Not signed in or session expired: sign in again using the correct contact and MFA. Do not assume AI stopped when the login expired; check the account session status.',
        'Broker not connected or authorization could not be confirmed: inspect Broker Account, account type and authorization. If changing limits, check every active/paused session, pending order and unresolved position; verify fresh broker data first. If the problem persists, record the exact status and seek support.',
        'No qualifying trade, risk veto or blocked: check the displayed Trade Readiness, Risk settings and notices. Wait for valid conditions; the AI does not need to trade continuously.',
        'Market closed or Broker M1 feed stale: a market holiday, closed session or missing fresh broker data can prevent new entries. Check market and feed status, confirm the broker connection and wait for fresh verified data. Do not force a restart to bypass a stale-data block.',
        'Unavailable, delayed, or unresolved: check the timestamp, selected broker and connection; compare with the broker’s official portal. Never regard a missing P&L or position count as zero. If real exposure needs attention, verify it through the official broker.',
        'For support, record the page, timestamp/timezone, selected account type, visible status and exact error. Share only non-sensitive screenshots; redact credentials, identifiers and personal financial information. If the app behaves unexpectedly, do not repeatedly submit a consequential action.',
      ]},
    ],
    links:[{label:'Open Account Security',href:'/security'},{label:'Change your profile or password',href:'/profile'},{label:'Reset a forgotten password',href:'/forgot-password'}],
  },
];

export function matchingGuideTopics(query: string): readonly GuideTopic[] {
  const tokens = query.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return GUIDE_TOPICS;
  return GUIDE_TOPICS.filter(topic => {
    const corpus = [topic.title, topic.category, topic.intro,
      ...topic.sections.flatMap(section => [section.title, ...section.items]),
      ...topic.links.map(link => link.label),
    ].join(' ').toLocaleLowerCase();
    return tokens.every(token => corpus.includes(token));
  });
}
