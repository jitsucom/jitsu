// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

// JITSU-304. The TXT record to add is shown in a dialog that the domain row opens. It is the only place that shows the host and
// the value of the record, so the control that opens it has to be reachable and usable from the keyboard.

const state = vi.hoisted(() => ({
  billing: { enabled: true, loading: false, settings: {} as any },
  entitlements: { loading: false, customDomains: true as boolean | null, identityStitching: true as boolean | null },
  featuresEnabled: [] as string[],
  response: {
    ok: true,
    verification: {
      status: "pending",
      txt: { host: "_jitsu-challenge.data.example.com", value: "jitsu-domain-verification=abc" },
      ancestors: [],
    },
  } as any,
  retry: vi.fn(),
  confirmOp: vi.fn(async (_message: string) => true),
}));

vi.mock("../../lib/context", () => ({
  useWorkspace: () => ({ id: "ws", slug: "ws", featuresEnabled: state.featuresEnabled }),
}));
vi.mock("../../components/Billing/BillingProvider", () => ({ useBilling: () => state.billing }));
vi.mock("../../lib/entitlements", () => ({ useEntitlements: () => ({ ...state.entitlements, retry: state.retry }) }));
vi.mock("../../lib/useApi", () => ({ get: vi.fn(async () => state.response) }));
vi.mock("../../lib/modal", () => ({ useAntdModal: () => ({}), getAntdModal: () => ({}) }));
vi.mock("../../lib/ui", () => ({ confirmOp: state.confirmOp, feedbackError: vi.fn() }));
vi.mock("next/router", () => ({ useRouter: () => ({ push: vi.fn(), query: {} }) }));
vi.mock("../../components/Workspace/WLink", () => ({
  WLink: ({ children, href }: any) => React.createElement("a", { href }, children),
}));
// The real button also enforces roles; here it only needs to expose what the
// editor passes it, so the tests can find the Add and remove buttons.
vi.mock("../../components/JitsuButton/JitsuButton", () => ({
  JitsuButton: ({ children, disabled, onClick, requiredPermission }: any) =>
    React.createElement("button", { disabled, onClick, "data-permission": requiredPermission }, children),
}));

// jsdom has no ResizeObserver, which antd's Tooltip (rc-trigger) subscribes to.
(globalThis as any).ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

const { DomainsEditor } = await import("../../components/DomainsEditor/DomainsEditor");

const renderEditor = () =>
  render(
    React.createElement(
      QueryClientProvider,
      { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
      React.createElement(DomainsEditor as any, {
        context: "site",
        value: ["data.example.com"],
        workspaceDomains: [],
        onChange: () => {},
      })
    )
  );

beforeEach(() => {
  state.billing = { enabled: true, loading: false, settings: {} };
  state.entitlements = { loading: false, customDomains: true, identityStitching: true };
  state.featuresEnabled = [];
});
afterEach(cleanup);

describe("the TXT record instructions of a domain", () => {
  it("open from a control a keyboard can reach: a button or a link with a target, not a bare anchor with a click handler", async () => {
    renderEditor();
    const text = await screen.findByText("TXT record instructions");
    // the element that handles the click is the text or its parent: find the closest one that is focusable by role
    const control = text.closest("button, a[href], [role='button'], [role='link']") as HTMLElement | null;
    expect(control, "the instructions are opened by an element with no role and no href").not.toBeNull();
    const focusable =
      control!.tagName === "BUTTON" || control!.hasAttribute("href") || control!.getAttribute("tabindex") === "0";
    expect(focusable).toBe(true);
  });
});

describe("the status of a domain that is not verified under enforce", () => {
  it("says Verification Required, and still offers the instructions", async () => {
    state.response = {
      ok: false,
      reason: "requires_verification",
      verification: {
        status: "pending",
        txt: { host: "_jitsu-challenge.data.example.com", value: "jitsu-domain-verification=abc" },
        ancestors: [],
      },
    };
    renderEditor();
    expect(await screen.findByText("Verification Required")).toBeTruthy();
    expect(screen.getByText("TXT record instructions")).toBeTruthy();
  });
});
