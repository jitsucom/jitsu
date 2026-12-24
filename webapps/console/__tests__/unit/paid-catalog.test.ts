// @vitest-environment jsdom
import React from "react";
import { PaidEditorGate } from "../../components/Billing/PaidFeatureGate";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ServicesCatalog } from "../../components/ServicesCatalog/ServicesCatalog";

const access = vi.hoisted(() => ({ paidFeatures: false as boolean | null, loading: false, retry: vi.fn() }));
vi.mock("../../lib/entitlements", () => ({ useEntitlements: () => access }));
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
});

it("keeps the Free catalog searchable and shows the upgrade notice only on selection", () => {
  access.paidFeatures = false;
  const setup = vi.fn();
  render(React.createElement(ServicesCatalog, { onClick: setup }));
  expect(screen.getByText("Shopify")).toBeTruthy();
  fireEvent.change(screen.getByPlaceholderText(/Search/), { target: { value: "github" } });
  expect(screen.queryByText("Shopify")).toBeNull();
  expect(screen.queryByText(/paid plan/)).toBeNull();
  fireEvent.click(screen.getByText("GitHub"));
  expect(screen.getByText(/Syncs require a paid plan/)).toBeTruthy();
  expect(screen.getByText("GitHub")).toBeTruthy();
  expect(setup).not.toHaveBeenCalled();
});

it("continues setup for paid workspaces", () => {
  access.paidFeatures = true;
  const setup = vi.fn();
  render(React.createElement(ServicesCatalog, { onClick: setup }));
  fireEvent.click(screen.getByText("GitHub"));
  expect(setup).toHaveBeenCalledWith("airbyte", "airbyte/source-github", undefined);
  expect(screen.queryByText(/paid plan/)).toBeNull();
});

it("offers a retry instead of an upgrade if the plan cannot be verified", () => {
  access.paidFeatures = null;
  const setup = vi.fn();
  render(React.createElement(ServicesCatalog, { onClick: setup }));
  fireEvent.click(screen.getByText("GitHub"));
  fireEvent.click(screen.getByText("Retry"));
  expect(access.retry).toHaveBeenCalledOnce();
  expect(screen.queryByText(/paid plan/)).toBeNull();
  expect(setup).not.toHaveBeenCalled();
});

it("opens the last selected connector exactly once when a pending lookup confirms paid access", () => {
  access.paidFeatures = null;
  access.loading = true;
  const setup = vi.fn();
  const catalog = () => React.createElement(ServicesCatalog, { onClick: setup });
  const { rerender } = render(catalog());
  fireEvent.click(screen.getByText("GitHub"));
  fireEvent.click(screen.getByText("Shopify"));
  expect(screen.getByRole("status")).toBeTruthy();
  expect(setup).not.toHaveBeenCalled();
  access.paidFeatures = true;
  access.loading = false;
  rerender(catalog());
  rerender(catalog());
  expect(setup).toHaveBeenCalledOnce();
  expect(setup).toHaveBeenCalledWith("airbyte", "airbyte/source-shopify", undefined);
});

it("keeps an open draft hidden during billing failure and restores it after retry", () => {
  const editor = (paidFeatures: boolean | null) =>
    React.createElement(
      PaidEditorGate,
      {
        access: {
          ...access,
          paidFeatures,
          failed: paidFeatures === null,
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
