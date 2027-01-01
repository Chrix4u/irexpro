export const darkWorkspace = {
  page: "#0b1020",
  surface: "#111d2d",
  raised: "#142338",
  border: "#34465e",
  text: "#f4f7ff",
  muted: "#aebbd1",
  accent: "#5eead4",
  warning: "#fbbf24",
  danger: "#fda4af",
  dangerSurface: "#361726",
  dangerBorder: "#9f3451",
  accentSurface: "#123338",
} as const;

export type WorkspaceTab =
  | "dashboard" | "contact-onboarding" | "profile-onboarding" | "eligibility-onboarding" | "ai"
  | "brokers" | "live" | "account" | "payments" | "reports" | "profile" | "security";
type Entry = { label: string } & (
  { tab: WorkspaceTab; href?: never } | { href: string; tab?: never }
);

export const workspaceNavigation: { label: string; items: Entry[] }[] = [
  { label: "Trading", items: [
    { label: "Dashboard", tab: "dashboard" },
    { label: "AI Trading", tab: "ai" },
    { label: "Portfolio", href: "/trade/portfolio" },
    { label: "Portfolio & Risk", href: "/portfolio" },
    { label: "Advanced AI Controls", href: "/settings/advanced-ai" },
    { label: "Positions & Activity", tab: "live" },
    { label: "Reports", tab: "reports" },
  ] },
  { label: "Account", items: [
    { label: "My Profile", tab: "profile" },
    { label: "Contact verification", tab: "contact-onboarding" },
    { label: "Broker Account", tab: "brokers" },
    { label: "Security", tab: "security" },
    { label: "Fees & Payments", tab: "payments" },
  ] },
];

export const workspaceTitle = (tab: WorkspaceTab) =>
  tab === "contact-onboarding" ? "Verify contact" : workspaceNavigation.flatMap(group => group.items).find(item => item.tab === tab)?.label ?? "Account";

export const isWideWorkspace = (width: number, fontScale: number) => width >= 768 && fontScale <= 1.3;
