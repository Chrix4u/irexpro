import { darkWorkspace, isWideWorkspace, workspaceNavigation } from "../native-workspace";
function luminance(hex: string) {
  const channels = hex.slice(1).match(/../g)!.map(v => parseInt(v, 16) / 255)
    .map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4);
  return channels[0] * .2126 + channels[1] * .7152 + channels[2] * .0722;
}
function contrast(a: string, b: string) {
  const values = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (values[0] + .05) / (values[1] + .05);
}
test("workspace labels remain readable on the page, cards and raised surfaces", () => {
  for (const surface of [darkWorkspace.page, darkWorkspace.surface, darkWorkspace.raised]) {
    for (const ink of [darkWorkspace.text, darkWorkspace.muted, darkWorkspace.accent, darkWorkspace.warning, darkWorkspace.danger]) {
      expect(contrast(surface, ink)).toBeGreaterThanOrEqual(4.5);
    }
  }
});
test("a phone keeps a drawer and a wide layout keeps its sidebar", () => {
  expect(isWideWorkspace(390, 1)).toBe(false);
  expect(isWideWorkspace(768, 1)).toBe(true);
  expect(isWideWorkspace(768, 1.5)).toBe(false);
});
test("navigation makes reports and account features native and labels web-only routes", () => {
  const items = workspaceNavigation.flatMap(group => group.items);
  expect(items.map(item => item.label)).toEqual(["Dashboard", "AI Trading", "Portfolio", "Portfolio & Risk", "Advanced AI Controls", "Positions & Activity", "Reports", "My Profile", "Contact verification", "Broker Account", "Security", "Fees & Payments"]);
  expect(items.find(item => item.label === "Contact verification")).toMatchObject({ tab: "contact-onboarding" });
  expect(items.find(item => item.label === "Reports")).toMatchObject({ tab: "reports" });
  expect(items.filter(item => "href" in item).map(item => item.label)).toEqual(["Portfolio", "Portfolio & Risk", "Advanced AI Controls"]);
});
