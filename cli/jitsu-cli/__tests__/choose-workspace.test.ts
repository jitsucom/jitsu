import { describe, expect, it } from "vitest";
import { chooseWorkspace } from "../src/lib/choose-workspace";

// JITSU-289: a key limited to one workspace lists only that workspace. A deploy whose project config names another workspace
// (staging) must not end up in the one it can see (production) just because it is the only one in the list.

const prod = { id: "prod-id", slug: "prod" };
const staging = { id: "staging-id", slug: "staging" };

describe("the workspace a deploy goes to", () => {
  it("takes the configured workspace, by id or by slug, when the list has it", () => {
    for (const configured of ["staging", "staging-id"]) {
      expect(chooseWorkspace({ configured: () => configured, workspaces: [prod, staging], interactive: true })).toEqual(
        {
          kind: "found",
          workspace: staging,
        }
      );
    }
  });

  // Reading the configured workspace can throw (a malformed ~/.jitsu/jitsu-cli.json); an explicit -w must not depend on it
  it("does not read the configured workspace when one is given explicitly", () => {
    let reads = 0;
    const configured = () => {
      reads++;
      throw new SyntaxError("malformed auth file");
    };
    expect(chooseWorkspace({ explicit: "prod", configured, workspaces: [prod], interactive: false })).toEqual({
      kind: "found",
      workspace: prod,
    });
    expect(chooseWorkspace({ explicit: "gone", configured, workspaces: [prod], interactive: false }).kind).toBe(
      "refuse"
    );
    expect(reads).toBe(0);
  });

  it("takes the only workspace when nothing is configured", () => {
    expect(chooseWorkspace({ workspaces: [prod], interactive: false })).toEqual({ kind: "found", workspace: prod });
  });

  it("asks when nothing is configured and there are several, and reports none when there are none", () => {
    expect(chooseWorkspace({ workspaces: [prod, staging], interactive: true })).toEqual({
      kind: "ask",
      workspaces: [prod, staging],
      warning: undefined,
    });
    expect(chooseWorkspace({ workspaces: [], interactive: true })).toEqual({ kind: "none" });
  });

  it("fails an explicit workspace that is not in the list, whatever else is there", () => {
    expect(
      chooseWorkspace({ explicit: "staging", configured: () => "prod", workspaces: [prod], interactive: true })
    ).toMatchObject({
      kind: "refuse",
    });
  });

  // The case of the key scoped to production, in a project that names staging
  it("does not pick the only workspace of the list when the configured one is not in it, in a CI run", () => {
    const choice = chooseWorkspace({ configured: () => "staging", workspaces: [prod], interactive: false });
    expect(choice.kind).toBe("refuse");
    expect((choice as any).message).toContain("staging");
    expect((choice as any).message).toContain("-w");
  });

  it("asks, even with one workspace, when the configured one is not in the list and a person is there", () => {
    expect(chooseWorkspace({ configured: () => "staging", workspaces: [prod], interactive: true })).toMatchObject({
      kind: "ask",
      workspaces: [prod],
      warning: expect.stringContaining("staging"),
    });
  });

  it("does the same for several workspaces: a stale configured one is a question to a person and a failure in CI", () => {
    expect(chooseWorkspace({ configured: () => "gone", workspaces: [prod, staging], interactive: true }).kind).toBe(
      "ask"
    );
    expect(chooseWorkspace({ configured: () => "gone", workspaces: [prod, staging], interactive: false }).kind).toBe(
      "refuse"
    );
  });

  it("reports none when the list is empty, configured or not", () => {
    expect(chooseWorkspace({ configured: () => "staging", workspaces: [], interactive: false })).toEqual({
      kind: "none",
    });
  });
});
