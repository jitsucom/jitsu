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
  let runner: string;
  try {
    const preset = fromProject.resolve("ts-jest");
    const hasJest = packageJson.devDependencies?.jest || packageJson.dependencies?.jest;
    runner = (hasJest ? fromProject : createRequire(preset)).resolve("jest");
  } catch (cause) {
    throw new Error(
      "Install jest and ts-jest in the extension project before running tests. Use Jest 29 for legacy matchers or migrate to Jest 30.",
      { cause }
    );
  }

  console.log(`Running tests for ${b(packageJson.name)}`);
  await fromProject(runner).run(["--passWithNoTests", "--projects", root, "--preset", "ts-jest"]);
}
