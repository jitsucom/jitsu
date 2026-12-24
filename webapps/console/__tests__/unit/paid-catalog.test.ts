// @vitest-environment jsdom
import React from "react";
import { PaidEditorGate } from "../../components/Billing/PaidFeatureGate";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ServicesCatalog } from "../../components/ServicesCatalog/ServicesCatalog";

const access = {
  customDomains: null,
  identityStitching: null,
  failed: false,
  functions: false,
  syncs: false as boolean | null,
  disabledBySettings: [] as ("Functions" | "Syncs")[],
  loading: false,
  retry: vi.fn(),
};
vi.mock("../../lib/context", () => ({
  useWorkspace: () => ({ slugOrId: "workspace", featuresEnabled: [] }),
  useAppConfig: () => ({}),
}));
vi.mock("../../lib/store", () => ({ useConfigObjectList: () => [] }));
vi.mock("../../lib/useApi", () => ({
  useApi: () => ({
    data: {
      sources: ["GitHub", "Shopify"].map(name => ({
        id: name,
        packageType: "airbyte",
        packageId: "airbyte/source-" + name.toLowerCase(),
        meta: { name, connectorSubtype: "api" },
      })),
    },
  }),
}));
vi.mock("../../components/GlobalError/GlobalError", () => ({ ErrorCard: () => null }));
vi.mock("../../components/GlobalLoader/GlobalLoader", () => ({ LoadingAnimation: () => null }));
afterEach(() => {
  cleanup();
  access.loading = false;
  access.functions = false;
  access.disabledBySettings = [];
});

it("keeps the Free catalog searchable and shows the upgrade notice only on selection", () => {
  access.syncs = false;
  const setup = vi.fn();
  render(React.createElement(ServicesCatalog, { access, onClick: setup }));
  expect(screen.getByText("Shopify")).toBeTruthy();
  fireEvent.change(screen.getByPlaceholderText(/Search/), { target: { value: "github" } });
  expect(screen.queryByText("Shopify")).toBeNull();
  expect(screen.queryByText(/paid plan/)).toBeNull();
  fireEvent.click(screen.getByText("GitHub"));
  expect(screen.getByText(/Syncs require a paid plan/)).toBeTruthy();
  expect(screen.getByText("GitHub")).toBeTruthy();
  expect(setup).not.toHaveBeenCalled();
});

it("shows a workspace denial instead of an upgrade when Syncs are explicitly disabled", () => {
  access.disabledBySettings = ["Syncs"];
  access.syncs = false;
  access.functions = true;
  const setup = vi.fn();
  render(React.createElement(ServicesCatalog, { access, onClick: setup }));
  expect(screen.queryByText(/Syncs are disabled/)).toBeNull();
  fireEvent.click(screen.getByText("GitHub"));
  expect(screen.getByText(/Syncs are disabled/)).toBeTruthy();
  expect(screen.queryByText("View plans")).toBeNull();
  expect(setup).not.toHaveBeenCalled();
});

it("continues setup for a Free workspace with only Syncs enabled", () => {
  access.syncs = true;
  const setup = vi.fn();
  render(React.createElement(ServicesCatalog, { access, onClick: setup }));
  fireEvent.click(screen.getByText("GitHub"));
  expect(setup).toHaveBeenCalledWith("airbyte", "airbyte/source-github", undefined);
  expect(screen.queryByText(/paid plan/)).toBeNull();
});

it("offers a retry instead of an upgrade if the plan cannot be verified", () => {
  access.syncs = null;
  const setup = vi.fn();
  render(React.createElement(ServicesCatalog, { access, onClick: setup }));
  fireEvent.click(screen.getByText("GitHub"));
  fireEvent.click(screen.getByText("Retry"));
  expect(access.retry).toHaveBeenCalledOnce();
  expect(screen.queryByText(/paid plan/)).toBeNull();
  expect(setup).not.toHaveBeenCalled();
});

it("opens the last selected connector exactly once when a pending lookup confirms paid access", () => {
  access.syncs = null;
  access.loading = true;
  const setup = vi.fn();
  const catalog = () => React.createElement(ServicesCatalog, { access, onClick: setup });
  const { rerender } = render(catalog());
  fireEvent.click(screen.getByText("GitHub"));
  fireEvent.click(screen.getByText("Shopify"));
  expect(screen.getByRole("status")).toBeTruthy();
  expect(setup).not.toHaveBeenCalled();
  access.syncs = true;
  access.loading = false;
  rerender(catalog());
  rerender(catalog());
  expect(setup).toHaveBeenCalledOnce();
  expect(setup).toHaveBeenCalledWith("airbyte", "airbyte/source-shopify", undefined);
});

it("drops a pending selection even while the dismissed catalog is still mounted", () => {
  access.syncs = null;
  access.loading = true;
  const setup = vi.fn();
  const session = new AbortController();
  const catalog = (signal: AbortSignal) => React.createElement(ServicesCatalog, { access, onClick: setup, signal });
  const { rerender } = render(catalog(session.signal));
  fireEvent.click(screen.getByText("GitHub"));
  session.abort();
  access.syncs = true;
  access.loading = false;
  rerender(catalog(session.signal));
  rerender(catalog(new AbortController().signal));
  expect(setup).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Shopify"));
  expect(setup).toHaveBeenCalledOnce();
  expect(setup).toHaveBeenCalledWith("airbyte", "airbyte/source-shopify", undefined);
});

it("keeps an open draft hidden during billing failure and restores it after retry", () => {
  const editor = (functions: boolean | null) =>
    React.createElement(
      PaidEditorGate,
      {
        access: {
          ...access,
          functions,
          syncs: false,
          failed: functions === null,
          customDomains: null,
          identityStitching: null,
        },
        feature: "Functions",
      },
      React.createElement("input")
    );
  const { rerender } = render(editor(null));
  expect(screen.queryByRole("textbox")).toBeNull();
  rerender(editor(true));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "draft" } });
  rerender(editor(null));
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.getByText("Retry")).toBeTruthy();
  rerender(editor(true));
  expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("draft");
  rerender(editor(false));
  expect(screen.queryByRole("textbox", { hidden: true })).toBeNull();
});
