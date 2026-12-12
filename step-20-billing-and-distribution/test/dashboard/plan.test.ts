/// <reference types="vite/client" />
// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { act } from "react";
const fixture = vi.hoisted(() => ({
  payload: {
    company: "Maple Trading",
    plan: "Pro",
    remaining: 0,
    used: 2000,
    allowance: 2000,
    reserved: 0,
    reset: "2027-01-01T00:00:00Z",
    options: ["Team"],
    targets: { Team: { monthly: 49, credits: 10000 } },
    advice: "Renewal pending",
  },
  app: { sendMessage: vi.fn().mockRejectedValue(new Error("unsupported")) },
  callTool: vi.fn().mockResolvedValue({
    ok: false,
    error: "Company request rate exceeded. Retry next minute.",
  }),
}));
vi.mock("../../widgets/shared/useMcpWidget", () => ({
  useMcpWidget: () => fixture,
}));
it("renders exhausted company usage and supports fallback when the host refuses chat", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  document.body.innerHTML = '<div id="root"></div>';
  await act(async () => {
    await import("../../widgets/plan/main");
  });
  const text = () => document.body.textContent!;
  expect(text()).toContain("Maple Trading");
  expect(text()).toContain("0 credits left");
  expect(text()).toContain("$49/month");
  expect(text()).toContain("10,000 credits");
  await act(async () => {
    document.querySelector<HTMLButtonElement>("footer button")!.click();
  });
  expect(fixture.app.sendMessage).toHaveBeenCalledOnce();
  expect(text()).toContain("Ask in chat:");
  expect(fixture.callTool).not.toHaveBeenCalled();
  await act(async () => {
    document.querySelector<HTMLButtonElement>("header button")!.click();
  });
  expect(fixture.callTool).toHaveBeenCalledWith("get_my_plan", {});
  expect(text()).toContain("Retry next minute.");
});
