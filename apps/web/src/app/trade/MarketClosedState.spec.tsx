import "@testing-library/jest-dom";
import {render,screen} from "@testing-library/react";
import {MarketClosedState} from "./MarketClosedState";

test("provides a safe preparation path while forex is closed",()=>{
  render(<MarketClosedState nextEligibleScanAt="2027-01-03T22:00:00Z"/>);
  expect(screen.getByRole("heading",{name:"Get ready while the market is closed"})).toBeVisible();
  expect(screen.getByRole("link",{name:"Open user guide"})).toHaveAttribute("href","/help");
  expect(screen.getByRole("link",{name:"Connect or review a broker"})).toHaveAttribute("href","/onboarding/broker");
  expect(screen.queryByRole("button",{name:/start AI trading/i})).not.toBeInTheDocument();
});
