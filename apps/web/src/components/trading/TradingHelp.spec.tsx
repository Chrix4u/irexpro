import "@testing-library/jest-dom";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TradingHelp } from "./TradingHelp";

test("each explanation is independent, keyboard reachable, and closes on Escape", async () => {
  const user = userEvent.setup();
  render(<div><TradingHelp topic="allocation"/><TradingHelp topic="session"/></div>);
  const allocation = screen.getByRole("button",{name:"Explain AI capital allocation"});
  const session = screen.getByRole("button",{name:"Explain AI session"});
  const note = screen.getByText(/not a deposit or a fixed amount/i);
  expect(note).not.toBeVisible();
  await user.tab();
  expect(allocation).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(allocation).toHaveAttribute("aria-expanded","true");
  expect(allocation).toHaveAttribute("aria-describedby", note.id);
  expect(note).toBeVisible();
  expect(session).toHaveAttribute("aria-expanded","false");
  await user.keyboard("{Escape}");
  expect(allocation).toHaveFocus();
  expect(allocation).toHaveAttribute("aria-expanded","false");
  expect(note).not.toBeVisible();
  await user.click(session);
  expect(screen.getByText(/Running means the session is active/)).toBeVisible();
  expect(note).not.toBeVisible();
  expect(allocation.getAttribute("aria-controls")).not.toEqual(session.getAttribute("aria-controls"));
});

test("a help control inside a form cannot submit trading settings", async () => {
  const user = userEvent.setup();
  const submit = jest.fn(event=>event.preventDefault());
  render(<form aria-label="Risk review" onSubmit={submit}><TradingHelp topic="lots"/></form>);
  const form = screen.getByRole("form",{name:"Risk review"});
  const button = within(form).getByRole("button",{name:"Explain Maximum lots per order"});
  await user.click(button);
  expect(submit).not.toHaveBeenCalled();
  expect(button).toHaveAttribute("type","button");
  expect(screen.getByText(/maximum is a ceiling/i)).toBeVisible();
});
