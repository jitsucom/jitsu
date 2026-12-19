// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
  verifyResponse: { outcome: "verified" } as any,
  confirm: vi.fn(),
  feedbackError: vi.fn(),
  onChange: vi.fn(async () => {}),
  gets: [] as { url: string; opts?: any }[],
  retry: vi.fn(),
  confirmOp: vi.fn(async (_message: string) => true),
}));

vi.mock("../../lib/context", () => ({
  useWorkspace: () => ({ id: "ws", slug: "ws", featuresEnabled: state.featuresEnabled }),
}));
vi.mock("../../components/Billing/BillingProvider", () => ({ useBilling: () => state.billing }));
vi.mock("../../lib/entitlements", () => ({ useEntitlements: () => ({ ...state.entitlements, retry: state.retry }) }));
vi.mock("../../lib/useApi", () => ({
  get: vi.fn(async (url: string, opts?: any) => {
    state.gets.push({ url, opts });
    return url.includes("/domain-verify") ? state.verifyResponse : state.response;
  }),
}));
vi.mock("../../lib/modal", () => ({
  useAntdModal: () => ({}),
  getAntdModal: () => ({ confirm: state.confirm, info: vi.fn() }),
}));
vi.mock("../../lib/ui", () => ({ confirmOp: state.confirmOp, feedbackError: state.feedbackError }));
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

const renderEditor = (context: "site" | "workspace" = "site") =>
  render(
    React.createElement(
      QueryClientProvider,
      { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
      React.createElement(DomainsEditor as any, {
        context,
        value: ["data.example.com"],
        workspaceDomains: [],
        onChange: state.onChange,
      })
    )
  );

beforeEach(() => {
  state.billing = { enabled: true, loading: false, settings: {} };
  state.entitlements = { loading: false, customDomains: true, identityStitching: true };
  state.featuresEnabled = [];
  state.confirm.mockReset();
  state.feedbackError.mockReset();
  state.onChange.mockClear();
  state.gets.length = 0;
  state.verifyResponse = { outcome: "verified" };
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

describe("adding a name that another workspace has verified, under enforce", () => {
  const verification = {
    status: "none",
    enforced: true,
    txt: { host: "_jitsu-challenge.taken.example.com", value: "jitsu-domain-verification=zzz" },
    ancestors: [],
  };
  const addName = async (name: string, context: "site" | "workspace" = "site") => {
    renderEditor(context);
    const input = screen.getByPlaceholderText("subdomain.mywebsite.com") as HTMLInputElement;
    fireEvent.change(input, { target: { value: name } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
  };

  // The takeover happens when the stream is SAVED, on the server. The dialog only explains and adds the name to the form, so cancelling anything changes
  // nothing on the server, and the old holder does not lose its route before this workspace has a stream for the name.
  it("for a claim that can be taken over: shows the TXT record and adds the name to the form, and calls nothing on the server", async () => {
    state.response = { ok: false, reason: "used_by_other_workspace", transferable: true, verification };
    await addName("taken.example.com");
    await waitFor(() => expect(state.confirm).toHaveBeenCalledTimes(1));
    const dialog = state.confirm.mock.calls[0][0];
    expect(dialog.okText).toBe("Add");
    expect(JSON.stringify(dialog.content)).toContain("_jitsu-challenge.taken.example.com");
    expect(JSON.stringify(dialog.content)).toMatch(/when you save/i);
    expect(state.onChange).not.toHaveBeenCalled(); // not before the user agrees
    await dialog.onOk();
    expect(state.onChange).toHaveBeenCalledWith(["data.example.com", "taken.example.com"]);
    expect(state.gets.some(g => g.url.includes("/domain-verify"))).toBe(false); // no takeover from the editor
  });

  // Workspace Domains has no Save button: its Add creates the domain object at once, so the takeover happens with that click. The text says so.
  it("in Workspace Domains the dialog says that Add commits at once, and does not promise a separate save", async () => {
    state.response = { ok: false, reason: "used_by_other_workspace", transferable: true, verification };
    await addName("taken.example.com", "workspace");
    await waitFor(() => expect(state.confirm).toHaveBeenCalledTimes(1));
    const text = JSON.stringify(state.confirm.mock.calls[0][0].content);
    expect(text).toMatch(/immediately|at once/i);
    expect(text).not.toMatch(/when you save/i);
  });

  // In Workspace Domains Add saves at once, and the server refuses a takeover while the other workspace's proof is in DNS or the new record has not spread.
  // The save runs in the callback of the dialog, outside the Add handler's catch: a rejection there left the dialog open and said nothing (review of 15 Dec 2026).
  it("shows the error when the save that the dialog's Add makes is refused, and does not leave a rejection behind", async () => {
    state.response = { ok: false, reason: "used_by_other_workspace", transferable: true, verification };
    const refusal = new Error("Domain taken.example.com is already in use by other workspace");
    state.onChange.mockRejectedValueOnce(refusal);
    await addName("taken.example.com", "workspace");
    await waitFor(() => expect(state.confirm).toHaveBeenCalledTimes(1));
    const dialog = state.confirm.mock.calls[0][0];
    await expect(dialog.onOk()).resolves.toBeUndefined();
    expect(state.feedbackError).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(state.feedbackError.mock.calls[0])).toContain("taken.example.com");
    expect(state.feedbackError.mock.calls[0][1]).toMatchObject({ error: refusal });
  });

  // The reason sits behind "Show details", a control that a keyboard cannot reach, and the dialog with the DNS record is closed by then: the notification itself has
  // to say why the name was not added (review of 15 Dec 2026). A long message is cut, and the full text stays in the details.
  it("says the reason in the notification itself, cut when it is long", async () => {
    state.response = { ok: false, reason: "used_by_other_workspace", transferable: true, verification };
    state.onChange.mockRejectedValueOnce(new Error("Domain taken.example.com is already in use by other workspace"));
    await addName("taken.example.com", "workspace");
    await waitFor(() => expect(state.confirm).toHaveBeenCalledTimes(1));
    await state.confirm.mock.calls[0][0].onOk();
    expect(state.feedbackError.mock.calls[0][0]).toContain("is already in use by other workspace");

    state.feedbackError.mockReset();
    state.confirm.mockReset();
    cleanup();
    state.response = { ok: false, reason: "used_by_other_workspace", transferable: true, verification };
    state.onChange.mockRejectedValueOnce(new Error("x".repeat(2000)));
    await addName("taken.example.com", "workspace");
    await waitFor(() => expect(state.confirm).toHaveBeenCalledTimes(1));
    await state.confirm.mock.calls[0][0].onOk();
    const message: string = state.feedbackError.mock.calls[0][0];
    expect(message.length).toBeLessThan(400);
    expect(message).toContain("taken.example.com");
  });

  // The server's message starts with the name, so for a long hostname the first 200 characters are the name and the reason is at the end (review of 15 Dec 2026).
  it("keeps the reason when the hostname is long: the cut takes the middle of the message", async () => {
    const longName = `${"a".repeat(55)}.${"b".repeat(55)}.${"c".repeat(55)}.example.com`; // about 180 characters
    state.response = { ok: false, reason: "used_by_other_workspace", transferable: true, verification };
    state.onChange.mockRejectedValueOnce(new Error(`Domain ${longName} is already in use by other workspace`));
    await addName(longName, "workspace");
    await waitFor(() => expect(state.confirm).toHaveBeenCalledTimes(1));
    await state.confirm.mock.calls[0][0].onOk();
    const message: string = state.feedbackError.mock.calls[0][0];
    expect(message).toContain("is already in use by other workspace");
    expect(message).toContain(longName); // the notification still names the domain once, in its own words
    expect(message.length).toBeLessThan(500);
  });

  it("says no reason when the error has none, and does not print undefined", async () => {
    state.response = { ok: false, reason: "used_by_other_workspace", transferable: true, verification };
    state.onChange.mockRejectedValueOnce("nothing useful");
    await addName("taken.example.com", "workspace");
    await waitFor(() => expect(state.confirm).toHaveBeenCalledTimes(1));
    await state.confirm.mock.calls[0][0].onOk();
    expect(state.feedbackError.mock.calls[0][0]).not.toContain("undefined");
  });

  it("for a claim that cannot be taken over (a grandfathered one): shows the usual error, no dialog", async () => {
    state.response = { ok: false, reason: "used_by_other_workspace", transferable: false, verification };
    await addName("taken.example.com");
    await waitFor(() => expect(state.feedbackError).toHaveBeenCalledTimes(1));
    expect(state.confirm).not.toHaveBeenCalled();
    expect(state.onChange).not.toHaveBeenCalled();
  });

  it("keeps the usual error when the server does not enforce (no transferable, no verification block)", async () => {
    state.response = { ok: false, reason: "used_by_other_workspace" };
    await addName("taken.example.com");
    await waitFor(() => expect(state.feedbackError).toHaveBeenCalledTimes(1));
    expect(state.confirm).not.toHaveBeenCalled();
    expect(state.onChange).not.toHaveBeenCalled();
  });
});
