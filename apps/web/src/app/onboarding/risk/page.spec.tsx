import "@testing-library/jest-dom";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import AiProtectionPage from "./page";
import { api } from "@/lib/api";

const auth: { user: { id: string } | null; restoring: boolean } = {
  user: { id: "user-one" }, restoring: false,
};
jest.mock("@/context/auth-context", () => ({
  useAuth: () => ({ ...auth, logout: jest.fn() }),
}));
jest.mock("@/lib/api", () => ({ api: { getRiskProfile: jest.fn() } }));
jest.mock("@/components/ui", () => ({
  DashboardShell: ({ children }: PropsWithChildren) => <div>{children}</div>,
  Card: ({ children, title }: PropsWithChildren<{ title?: string }>) => <section><h2>{title}</h2>{children}</section>,
  Alert: ({ children }: PropsWithChildren) => <div role="alert">{children}</div>,
  Badge: ({ children }: PropsWithChildren) => <span>{children}</span>,
  LoadingSpinner: ({ text }: { text: string }) => <span>{text}</span>,
}));
const get = api.getRiskProfile as jest.Mock;
const profile = {
  userId: "user-one", killSwitchActive: false,
  maxDailyLossPercent: "5", maxDrawdownPercent: "10",
  allowedTradingModes: "PAPER_ONLY",
};

describe("read-only AI Protection profile", () => {
  beforeEach(() => {
    auth.user = { id: "user-one" };
    auth.restoring = false;
    get.mockReset();
  });

  it.each([
    ["PAPER_ONLY", "Paper only (PAPER_ONLY)"],
    ["SEMI_AUTO", "Semi-auto (SEMI_AUTO)"],
    ["FULL_AUTO", "Full auto (FULL_AUTO)"],
    ["UNKNOWN", "Unavailable"],
    [null, "Unavailable"],
  ])("displays the server mode %p without inferring an active session", async (mode, label) => {
    get.mockResolvedValueOnce({ ...profile, allowedTradingModes: mode });
    render(<AiProtectionPage />);
    expect(await screen.findByRole("heading", { name: "LIVE trading permission" })).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(label);
    expect(screen.getByText(/not proof of LIVE policy approval/)).toBeInTheDocument();
    expect(screen.getByText(/Paper only blocks new LIVE orders/)).toBeInTheDocument();
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("does not report protection online before the query completes", async () => {
    let resolve!: (value: unknown) => void;
    get.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
    render(<AiProtectionPage />);
    expect(screen.getByText("Checking protection status…")).toBeInTheDocument();
    expect(screen.queryByText("Protection online")).not.toBeInTheDocument();
    await act(async () => resolve(profile));
    expect(screen.getByText("Protection online")).toBeInTheDocument();
  });

  it("clears errors and retries a failed query", async () => {
    get.mockRejectedValueOnce(new TypeError("network")).mockResolvedValueOnce(profile);
    render(<AiProtectionPage />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Unable to reach the server");
    expect(screen.getByText("Protection status unavailable")).toBeInTheDocument();
    expect(screen.queryByText("Protection online")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry risk profile" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Paper only (PAPER_ONLY)");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("rejects a profile for a different user", async () => {
    get.mockResolvedValueOnce({ ...profile, userId: "other" });
    render(<AiProtectionPage />);
    expect(await screen.findByRole("alert")).toHaveTextContent("valid risk profile for this account");
    expect(screen.queryByRole("heading", { name: "LIVE trading permission" })).not.toBeInTheDocument();
  });

  it("does not query during authentication restoration", async () => {
    auth.restoring = true;
    render(<AiProtectionPage />);
    expect(screen.getByText("Restoring session…")).toBeInTheDocument();
    expect(get).not.toHaveBeenCalled();
  });

  it("discards a delayed prior-user response", async () => {
    let resolve!: (value: unknown) => void;
    get.mockImplementationOnce(() => new Promise(r => { resolve = r; }))
      .mockResolvedValueOnce({ ...profile, userId: "user-two", allowedTradingModes: "SEMI_AUTO" });
    const { rerender } = render(<AiProtectionPage />);
    auth.user = { id: "user-two" };
    rerender(<AiProtectionPage />);
    expect(await screen.findByRole("status")).toHaveTextContent("Semi-auto (SEMI_AUTO)");
    await act(async () => resolve({ ...profile, allowedTradingModes: "FULL_AUTO" }));
    expect(screen.getByRole("status")).not.toHaveTextContent("Full auto (FULL_AUTO)");
    expect(screen.getByRole("status")).toHaveTextContent("Semi-auto (SEMI_AUTO)");
  });

  it("hides the previous profile immediately on user change", async () => {
    get.mockResolvedValueOnce(profile).mockReturnValueOnce(new Promise(() => {}));
    const { rerender } = render(<AiProtectionPage />);
    expect(await screen.findByRole("status")).toHaveTextContent("Paper only (PAPER_ONLY)");
    auth.user = { id: "user-two" };
    rerender(<AiProtectionPage />);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.getByText("Checking protection status…")).toBeInTheDocument();
  });
});
