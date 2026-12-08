import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runTests } from "@vscode/test-electron";

const packageRoot = fileURLToPath(new URL("../../", import.meta.url));
const workspacePath = mkdtempSync(path.join(tmpdir(), "paseo-vscode-workspace-"));
const userDataDir = mkdtempSync(path.join(tmpdir(), "paseo-vscode-user-data-"));

delete process.env.ELECTRON_RUN_AS_NODE;
for (const key of Object.keys(process.env)) {
  if (key.startsWith("VSCODE_")) {
    delete process.env[key];
  }
}

const displayArgs =
  process.platform === "linux" && process.env.DISPLAY ? ["--ozone-platform=x11"] : ["--headless"];

try {
  await runTests({
    version: process.env.PASEO_VSCODE_TEST_VERSION ?? "stable",
    extensionDevelopmentPath: packageRoot,
    extensionTestsPath: path.join(packageRoot, "dist", "test", "vscode-smoke.js"),
    launchArgs: [
      workspacePath,
      "--disable-extensions",
      "--disable-workspace-trust",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--no-sandbox",
      ...displayArgs,
      `--user-data-dir=${userDataDir}`,
    ],
  });
} finally {
  rmSync(workspacePath, { recursive: true, force: true });
  rmSync(userDataDir, { recursive: true, force: true });
}
