import { createRequire } from "node:module";
import { resolve } from "node:path";
import { loadPackageJson } from "./shared";
import { b } from "../lib/chalk-code-highlight";

export async function test({ dir }: { dir?: string }) {
  const { packageJson, projectDir } = await loadPackageJson(dir || process.cwd());
  const root = resolve(projectDir);
  const fromProject = createRequire(resolve(root, "package.json"));

  // Keep the extension's Jest version. Older templates only declared ts-jest,
  // whose Jest peer may be isolated from the project by the package manager.
  const hasJest = packageJson.devDependencies?.jest || packageJson.dependencies?.jest;
  let runner: string;
  try {
    const preset = fromProject.resolve("ts-jest");
    runner = (hasJest ? fromProject : createRequire(preset)).resolve("jest");
  } catch (cause) {
    throw new Error(
      "Install jest and ts-jest in the extension project before running tests. Use Jest 29 for legacy matchers or migrate to Jest 30.",
      { cause }
    );
  }

  const jest = fromProject(runner);
  // A clean install of the old template can pair Jest 29 types with a
  // Jest 30 peer, which has removed matchers such as toThrowError.
  if (!hasJest && packageJson.devDependencies?.["@types/jest"]) {
    const types = fromProject("@types/jest/package.json");
    if (types.version.startsWith("29.") && jest.getVersion().startsWith("30.")) {
      throw new Error(
        "This extension uses Jest 29 types, but ts-jest resolved Jest 30. Run npm install -D jest@29 in the extension or migrate its types and matchers to Jest 30."
      );
    }
  }

  console.log(`Running tests for ${b(packageJson.name)}`);
  await jest.run(["--passWithNoTests", "--projects", root, "--preset", "ts-jest"]);
}
