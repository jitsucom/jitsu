// @vitest-environment jsdom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Overlay } from "../../components/Overlay/Overlay";
import { DomainSelector } from "../../components/TrackingIntegrationDocumentation/TrackingIntegrationDocumentation";

(globalThis as any).ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

afterEach(cleanup);

describe("DomainSelector keyboard accessibility", () => {
  it("exposes a native button trigger that toggles the menu and selects an item", async () => {
    const onChange = vi.fn();
    render(
      React.createElement(DomainSelector, {
        domains: ["a.example.com", "b.example.com"],
        domain: "a.example.com",
        onChange,
      })
    );

    const trigger = screen.getByRole("button", { name: /select tracking domain/i });
    expect(trigger.tagName).toBe("BUTTON");
    expect(trigger.getAttribute("type")).toBe("button");
    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(await screen.findByRole("menu")).toBeTruthy();

    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    const optionB = await screen.findByRole("menuitem", { name: /b\.example\.com/ });
    optionB.focus();

    fireEvent.click(optionB);
    expect(onChange).toHaveBeenCalledWith("b.example.com");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
  });

  it("closes only the dropdown on Escape inside Overlay, then closes Overlay on the next Escape", async () => {
    const onOverlayClose = vi.fn();
    render(
      React.createElement(
        Overlay,
        { onClose: onOverlayClose },
        React.createElement(DomainSelector, {
          domains: ["a.example.com", "b.example.com"],
          domain: "a.example.com",
          onChange: vi.fn(),
        })
      )
    );

    const trigger = screen.getByRole("button", { name: /select tracking domain/i });
    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    const optionA = await screen.findByRole("menuitem", { name: /a\.example\.com/ });
    optionA.focus();
    fireEvent.keyDown(optionA, { key: "Escape", code: "Escape", keyCode: 27 });

    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
    expect(onOverlayClose).not.toHaveBeenCalled();

    fireEvent.keyDown(trigger, { key: "Escape", code: "Escape", keyCode: 27 });
    expect(onOverlayClose).toHaveBeenCalledTimes(1);
  });
});
