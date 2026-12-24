import { expect, it } from "vitest";
import { packageJsonTemplate } from "../src/templates/functions";

it("uses the project's Jest even when the extension pins an older CLI", () => {
  const project = packageJsonTemplate({ packageName: "extension", jitsuVersion: "2.14.0-beta.59" });

  expect(project.devDependencies["jitsu-cli"]).toBe("2.14.0-beta.59");
  expect(project.scripts.test).toBe("jest --preset ts-jest --passWithNoTests");
});
