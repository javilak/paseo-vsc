import { chromium } from "playwright";
import { downloadAndUnzipVSCode } from "@vscode/test-electron";
import { randomBytes } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  answerPasswordPrompt,
  launchVsCode,
  openPaseo,
  sleep,
  waitForAppFrame,
  waitForCdp,
  waitForWorkbench,
} from "./lib/cdp-harness.mjs";
import { connectSeedClient } from "./lib/daemon-seed.mjs";
import { startDaemon } from "./lib/daemon-harness.mjs";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(scriptDir, "..");
const vscodeVersion = process.env.PASEO_VSCODE_TEST_VERSION ?? "1.124.2";
const daemonPort = Number(process.env.PASEO_VSCODE_E2E_DAEMON_PORT ?? 6788);
const cdpPort = Number(process.env.PASEO_VSCODE_E2E_CDP_PORT ?? 9230);
const runHeadless = process.env.PASEO_VSCODE_E2E_HEADLESS === "1";
const artifactDir =
  process.env.PASEO_VSCODE_E2E_ARTIFACT_DIR ?? path.join(packageRoot, "artifacts", "vscode-e2e");
const workspaceMarkerSelector = '[data-testid="workspace-header-title"]';
const splashSelector = '[data-testid="startup-splash"]';
const linkedFileRelativePath = ".github/paseo-vscode-cdp.ts";
const linkedFileLine = 3;
const linkedFileTarget = `${linkedFileRelativePath}:${linkedFileLine}`;
// Keep the provider active after the valid diagram has rendered. The mock provider emits each
// tokenizer chunk at the configured interval, so this creates a bounded observation window even
// when CI iframe rendering is slower than local rendering.
const streamingHoldSuffix = Array.from(
  { length: 80 },
  (_, index) => `hold-${String(index + 1).padStart(2, "0")}`,
).join(" ");
const streamedTranscript = [
  "```mermaid",
  "flowchart LR",
  "  Bridge --> Runtime",
  "  Runtime --> NativeLink",
  "```",
  "",
  streamingHoldSuffix,
  "",
  `[Open source file](${linkedFileRelativePath})`,
  "",
  `[${linkedFileTarget}](${linkedFileRelativePath}#L${linkedFileLine})`,
].join("\n");

const log = (...args) => console.log("[vscode-e2e]", ...args);

async function readWorkspaceState(frame) {
  return frame.evaluate(
    (selectors) => {
      const workspaceMarker = document.querySelector(selectors.workspaceMarker);
      return {
        bodyTextHead: (document.body?.innerText ?? "").slice(0, 1200),
        hasMessageInputRoot: !!document.querySelector('[data-testid="message-input-root"]'),
        hasSplash: !!document.querySelector(selectors.splash),
        hasWorkspaceMarker: !!workspaceMarker,
        hasWorkspaceTabsRow: !!document.querySelector('[data-testid="workspace-tabs-row"]'),
        rootChildCount: document.querySelector("#root")?.childElementCount ?? -1,
        url: location.href,
        workspaceTitle: workspaceMarker?.textContent?.trim() ?? "",
      };
    },
    { splash: splashSelector, workspaceMarker: workspaceMarkerSelector },
  );
}

async function waitForWorkspace(frame, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastState = null;
  while (Date.now() < deadline) {
    lastState = await readWorkspaceState(frame).catch((error) => ({ error: error.message }));
    if (
      !lastState.hasSplash &&
      (lastState.hasWorkspaceMarker ||
        lastState.hasMessageInputRoot ||
        lastState.hasWorkspaceTabsRow)
    ) {
      return lastState;
    }
    await sleep(300);
  }
  throw new Error(
    `Paseo workspace did not render before timeout. Last state: ${JSON.stringify(lastState)}`,
  );
}

async function readMessageInputState(frame) {
  return frame.evaluate(() => {
    const textarea = Array.from(
      document.querySelectorAll('[data-testid="message-input-root"] textarea'),
    ).find(
      (candidate) =>
        candidate instanceof HTMLTextAreaElement &&
        candidate.getClientRects().length > 0 &&
        getComputedStyle(candidate).visibility !== "hidden",
    );
    if (!(textarea instanceof HTMLTextAreaElement)) {
      return { present: false };
    }
    return {
      present: true,
      focused: document.activeElement === textarea,
      value: textarea.value,
      selectionStart: textarea.selectionStart,
      selectionEnd: textarea.selectionEnd,
    };
  });
}

async function waitForMessageInputState(frame, timeoutMs, predicate, label) {
  const deadline = Date.now() + timeoutMs;
  let lastState = null;
  while (Date.now() < deadline) {
    lastState = await readMessageInputState(frame).catch((error) => ({ error: error.message }));
    if (predicate(lastState)) {
      return lastState;
    }
    await sleep(150);
  }
  throw new Error(
    `editing-shortcuts: ${label} not reached. Last state: ${JSON.stringify(lastState)}`,
  );
}

// Guards the bootstrap's capture-phase editing-shortcut handler
// (webview-preload/editing-shortcuts.ts). Uses Ctrl combos, which exercise the
// same handler the mac Cmd combos hit; the modifier mapping is unit-tested.
async function runEditingShortcutsProbe(appFrame) {
  const probeText = `paseo edit probe ${Date.now()}`;
  const textarea = appFrame.locator('[data-testid="message-input-root"] textarea:visible').first();
  await textarea.click();
  await waitForMessageInputState(appFrame, 10_000, (s) => s.present && s.focused, "composer focus");

  const keyboard = appFrame.page().keyboard;
  await keyboard.type(probeText);
  await waitForMessageInputState(
    appFrame,
    10_000,
    (s) => s.value === probeText,
    "typed probe text",
  );

  // A synthetic (untrusted) Ctrl+A cannot trigger the browser's native
  // select-all, so a full selection here proves the bootstrap handler itself
  // handled the combo. This is what fails if the capture listener is removed.
  await appFrame.evaluate(() => {
    document.activeElement?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "a", ctrlKey: true, bubbles: true, cancelable: true }),
    );
  });
  await waitForMessageInputState(
    appFrame,
    5_000,
    (s) => s.selectionStart === 0 && s.selectionEnd === probeText.length,
    "select-all selection",
  );

  // Real keystrokes: the handler preventDefaults the native editing path, so a
  // successful cut/paste round-trip proves document.execCommand("cut"/"paste")
  // works against the real clipboard inside the webview.
  await keyboard.press("Control+x");
  await waitForMessageInputState(appFrame, 5_000, (s) => s.value === "", "cut emptied composer");

  await keyboard.press("Control+v");
  await waitForMessageInputState(
    appFrame,
    5_000,
    (s) => s.value === probeText,
    "paste restored probe text",
  );

  log("editing-shortcuts passed");
}

async function screenshot(workbench, name, { required = false } = {}) {
  mkdirSync(artifactDir, { recursive: true });
  const file = path.join(artifactDir, `${name}.png`);
  try {
    await workbench.screenshot({ path: file });
  } catch (error) {
    log("screenshot failed", error.message);
    if (required) throw error;
  }
  log("screenshot", file);
}

function writeArtifact(name, data) {
  mkdirSync(artifactDir, { recursive: true });
  writeFileSync(path.join(artifactDir, name), `${data}\n`);
}

async function terminateVsCode(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([
    new Promise((resolve) => child.once("exit", resolve)),
    sleep(5_000).then(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      return undefined;
    }),
  ]);
}

async function waitForProbe(label, probe, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let lastValue;
  while (Date.now() < deadline) {
    lastValue = await probe();
    if (lastValue?.ready) return lastValue;
    await sleep(200);
  }
  throw new Error(`${label} did not become ready. Last probe: ${JSON.stringify(lastValue)}`);
}

function buildAgentRoute(frameUrl, serverId, workspaceId, agentId) {
  const route = new URL(frameUrl);
  route.pathname = `/h/${encodeURIComponent(serverId)}/workspace/${encodeURIComponent(workspaceId)}`;
  route.search = `?open=${encodeURIComponent(`agent:${agentId}`)}`;
  route.hash = "";
  return route.href;
}

async function readSeededAgentTabState(appFrame, agentId) {
  const expectedTabTestId = `workspace-tab-agent_${agentId}`;
  return appFrame.evaluate((tabTestId) => {
    const isRendered = (element) =>
      element.getClientRects().length > 0 && getComputedStyle(element).visibility !== "hidden";
    const tabs = Array.from(document.querySelectorAll("[data-testid]")).filter(
      (element) => element.getAttribute("data-testid") === tabTestId,
    );
    const visibleTabs = tabs.filter(isRendered);
    const messageInputs = document.querySelectorAll('[data-testid="message-input-root"]');
    return {
      hasVisibleMessageInput: Array.from(messageInputs).some(isRendered),
      selectedTabCount: visibleTabs.filter((tab) => tab.getAttribute("aria-selected") === "true")
        .length,
      tabCount: tabs.length,
      url: location.href,
      visibleTabCount: visibleTabs.length,
    };
  }, expectedTabTestId);
}

async function openSeededAgent(appFrame, seed, workbench) {
  const route = buildAgentRoute(appFrame.url(), seed.serverId, seed.workspaceId, seed.agentId);
  await appFrame.evaluate((url) => {
    history.pushState({}, "", url);
    window.dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
  }, route);
  try {
    await waitForProbe(
      `seeded agent tab ${seed.agentId}`,
      async () => {
        const state = await readSeededAgentTabState(appFrame, seed.agentId);
        return { ready: state.selectedTabCount > 0 && state.hasVisibleMessageInput, ...state };
      },
      30_000,
    );
  } catch (error) {
    await screenshot(workbench, "open-seeded-agent-failure");
    throw error;
  }
  // Upstream re-applies the stale ?open query after our synthetic popstate, so strip it here.
  await appFrame.evaluate(() => {
    const url = new URL(location.href);
    if (!url.searchParams.has("open")) {
      return;
    }
    url.searchParams.delete("open");
    history.replaceState(history.state, "", url.href);
  });
}

async function runFileUriDropProbe(appFrame, linkedFile) {
  const textarea = appFrame.locator('[data-testid="message-input-root"] textarea:visible').first();
  await textarea.fill("");
  const dataTransfer = await appFrame.evaluateHandle((fileUri) => {
    const transfer = new DataTransfer();
    transfer.setData("text/uri-list", fileUri);
    return transfer;
  }, pathToFileURL(linkedFile).href);
  try {
    await textarea.dispatchEvent("dragenter", { dataTransfer });
    await textarea.dispatchEvent("dragover", { dataTransfer });
    await textarea.dispatchEvent("drop", { dataTransfer });
    const mention = `"${linkedFileRelativePath}"`;
    await waitForProbe(
      "file URI drop mention",
      async () => {
        const value = await textarea.inputValue();
        return { ready: value === mention, value };
      },
      10_000,
    );
    log("file-uri-drop passed", mention);
    await textarea.fill("");
  } finally {
    await dataTransfer.dispose();
  }
}

async function runAddToChatProbe(workbench, appFrame, linkedFile) {
  const keyboard = workbench.keyboard;
  const addToChat = async () => {
    await keyboard.press("Shift+F10");
    const item = workbench.locator(".monaco-menu").getByText("添加到 Paseo 聊天", { exact: true });
    await item.waitFor({ timeout: 10000 });
    await waitForProbe(
      "focus Add to Paseo Chat",
      async () => {
        const focused = await workbench
          .locator(".monaco-menu .focused .action-label")
          .allTextContents();
        const ready = focused.includes("添加到 Paseo 聊天");
        if (!ready) await keyboard.press("ArrowDown");
        return { ready, focused };
      },
      5000,
    );
    await keyboard.press("Enter");
    await item.waitFor({ state: "hidden", timeout: 5000 });
  };
  await keyboard.press("Home");
  await keyboard.type("// unsaved ");
  await keyboard.press("Home");
  await keyboard.press("ArrowUp");
  await keyboard.press("Shift+ArrowDown");
  await keyboard.press("Shift+ArrowDown");
  await addToChat();
  const expected = [
    `${linkedFileRelativePath}:2-3`,
    "```",
    "export const second = 2;",
    "// unsaved export const selectedByNativeLink = 3;",
    "```",
  ].join("\n");
  await waitForMessageInputState(appFrame, 10000, (s) => s.value === expected, "unsaved selection");
  if (readFileSync(linkedFile, "utf8").includes("unsaved"))
    throw new Error("Editor buffer was saved");
  await editorTabTitle(workbench, path.basename(linkedFile)).click();
  await keyboard.press("ArrowRight");
  await addToChat();
  await waitForMessageInputState(
    appFrame,
    10000,
    (s) => s.value === `${expected}\n${linkedFileRelativePath}`,
    "path appended to draft",
  );
  await screenshot(workbench, "add-to-chat-preview", { required: true });
  log("add-to-chat passed");
}

async function assertDiagramLabels(svg, labels) {
  await svg.waitFor({ state: "visible", timeout: 30_000 });
  await waitForProbe(
    `Mermaid labels ${labels.join(", ")}`,
    async () => {
      const text = await svg.textContent().catch(() => "");
      return { ready: labels.every((label) => text?.includes(label)), text };
    },
    30_000,
  );
}

async function assertDiagramWhileAgentRuns(appFrame, svg, labels) {
  await svg.waitFor({ state: "visible", timeout: 30_000 });
  const stopButton = appFrame.getByRole("button", { name: "Stop agent" });
  await waitForProbe(
    `streaming Mermaid labels ${labels.join(", ")}`,
    async () => {
      const [text, running] = await Promise.all([
        svg.textContent().catch(() => ""),
        stopButton.isVisible().catch(() => false),
      ]);
      return { ready: running && labels.every((label) => text?.includes(label)), running, text };
    },
    30_000,
  );
}

async function assertNativeEditorLocation(workbench, fileName, line) {
  return waitForProbe(
    `VS Code editor ${fileName}:${line}`,
    () =>
      workbench.evaluate(
        ({ expectedFileName, expectedLine }) => {
          const activeTabs = document.querySelectorAll(".tabs-container .tab.active");
          const activeTab = activeTabs[0];
          const tabText = `${activeTab?.getAttribute("aria-label") ?? ""} ${activeTab?.textContent ?? ""}`;
          const statusItems = Array.from(document.querySelectorAll(".statusbar-item")).map((item) =>
            `${item.getAttribute("aria-label") ?? ""} ${item.textContent ?? ""}`.trim(),
          );
          const activeLineNumbers = Array.from(
            document.querySelectorAll(".monaco-editor.focused .line-numbers.active-line-number"),
          ).map((item) => item.textContent?.trim() ?? "");
          const linePattern = new RegExp(`(?:Ln|Line)\\s*${expectedLine}(?:\\D|$)`, "i");
          return {
            activeLineNumbers,
            ready:
              activeTabs.length === 1 &&
              tabText.includes(expectedFileName) &&
              (activeLineNumbers.includes(String(expectedLine)) ||
                statusItems.some((item) => linePattern.test(item))),
            statusItems,
            tabText,
          };
        },
        { expectedFileName: fileName, expectedLine: line },
      ),
    30_000,
  );
}

function parseWorkspaceRoute(frameUrl) {
  const match = new URL(frameUrl).pathname.match(/^\/h\/([^/]+)\/workspace\/([^/]+)$/);
  if (!match?.[1] || !match[2]) {
    throw new Error(`Cannot seed an agent from non-workspace route ${frameUrl}.`);
  }
  return { serverId: decodeURIComponent(match[1]), workspaceId: decodeURIComponent(match[2]) };
}

async function runRichTranscriptAndFileLinkSpec({
  appFrame,
  password,
  port,
  workbench,
  workspaceDir,
}) {
  const linkedFile = path.join(workspaceDir, linkedFileRelativePath);
  mkdirSync(path.dirname(linkedFile), { recursive: true });
  writeFileSync(
    linkedFile,
    [
      "export const first = 1;",
      "export const second = 2;",
      "export const selectedByNativeLink = 3;",
      "export const fourth = 4;",
    ].join("\n"),
  );

  const route = parseWorkspaceRoute(appFrame.url());
  const client = await connectSeedClient({ port, password });
  try {
    const serverInfo = client.getLastServerInfoMessage();
    if (serverInfo?.serverId !== route.serverId) {
      throw new Error(
        `Seed client resolved server ${serverInfo?.serverId ?? "unknown"}, expected ${route.serverId}.`,
      );
    }
    const agent = await client.createAgent({
      provider: "mock",
      cwd: workspaceDir,
      workspaceId: route.workspaceId,
      title: "VS Code rich transcript fixture",
      modeId: "load-test",
      model: "e2e-fast-stream",
      featureValues: {
        mockStreamingAssistantResponse: streamedTranscript,
        mockStreamingAssistantIntervalMs: 100,
      },
    });
    const seed = { ...route, agentId: agent.id };
    await openSeededAgent(appFrame, seed, workbench);
    await runFileUriDropProbe(appFrame, linkedFile);
    await client.sendAgentMessage(agent.id, "Render the diagram and link the generated file.");

    const inlineDiagram = appFrame.getByRole("img", { name: "Diagram" }).last();
    const inlineSvg = inlineDiagram.locator("iframe").contentFrame().locator("#diagram svg");
    await assertDiagramWhileAgentRuns(appFrame, inlineSvg, ["Bridge", "Runtime"]);
    log("Mermaid streaming active-turn check passed");
    await client.waitForFinish(agent.id, 30_000);
    await assertDiagramLabels(inlineSvg, ["Bridge", "Runtime", "NativeLink"]);
    const fileLink = appFrame.getByText(linkedFileTarget, { exact: true }).last();
    await fileLink.waitFor({ state: "visible", timeout: 30_000 });
    await screenshot(workbench, "rich-transcript-inline-success", { required: true });

    await appFrame.getByTestId("mermaid-viewport-canvas").last().hover();
    await appFrame.getByTestId("mermaid-fullscreen").last().click();
    const fullscreenViewport = appFrame.getByTestId("mermaid-fullscreen-viewport");
    await fullscreenViewport.waitFor({ state: "visible", timeout: 30_000 });
    const fullscreenSvg = fullscreenViewport
      .getByTestId("mermaid-fullscreen-viewport-canvas")
      .locator("iframe")
      .contentFrame()
      .locator("#diagram svg");
    await assertDiagramLabels(fullscreenSvg, ["Bridge", "Runtime", "NativeLink"]);
    await screenshot(workbench, "rich-transcript-fullscreen-success", { required: true });
    await appFrame.getByTestId("mermaid-fullscreen-close").click();
    await fullscreenViewport.waitFor({ state: "detached", timeout: 10_000 });

    await appFrame.getByText("Open source file", { exact: true }).last().click();
    await assertNativeEditorLocation(workbench, path.basename(linkedFile), 1);
    await editorTabTitle(workbench, path.basename(workspaceDir)).click();
    await fileLink.click();
    const editor = await assertNativeEditorLocation(
      workbench,
      path.basename(linkedFile),
      linkedFileLine,
    );
    await screenshot(workbench, "native-file-link-success", { required: true });
    log("rich-transcript-file-link passed", JSON.stringify(editor));
    await runAddToChatProbe(workbench, appFrame, linkedFile);
  } finally {
    await client.close().catch(() => undefined);
  }
}

function editorTabTitle(workbench, name) {
  return workbench.locator(".tabs-container .tab").getByText(name, { exact: true });
}

async function runWorkspaceTabTitleSpec({
  appFrame,
  daemonHome,
  password,
  workbench,
  initialName,
}) {
  const initialRoute = new URL(appFrame.url()).pathname;
  const { serverId } = parseWorkspaceRoute(appFrame.url());
  const secondDirectory = path.join(daemonHome, "second-workspace");
  mkdirSync(secondDirectory);
  const client = await connectSeedClient({ port: daemonPort, password });
  try {
    const { workspace, error } = await client.openProject(secondDirectory);
    if (!workspace) throw new Error(`Failed to open second workspace: ${error}`);
    const navigate = (target) =>
      appFrame.evaluate((pathname) => {
        history.pushState({}, "", pathname);
        window.dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
      }, target);
    await navigate(
      `/h/${encodeURIComponent(serverId)}/workspace/${encodeURIComponent(workspace.id)}`,
    );
    await editorTabTitle(workbench, workspace.name).waitFor({ timeout: 15_000 });
    const title = "Renamed workspace";
    await client.setWorkspaceTitle(workspace.id, title);
    await editorTabTitle(workbench, title).waitFor({ timeout: 15_000 });
    await screenshot(workbench, "workspace-editor-tab-title", { required: true });
    await navigate(initialRoute);
    await editorTabTitle(workbench, initialName).waitFor({ timeout: 15_000 });
    log("Editor tab title followed workspace switches and rename");
  } finally {
    await client.close().catch(() => undefined);
  }
}

async function runPluginSettingsSpec(appFrame, password, daemonHome) {
  const { serverId } = parseWorkspaceRoute(appFrame.url());
  const client = await connectSeedClient({ port: daemonPort, password });
  try {
    await client.patchDaemonConfig({ pluginsEnabled: true });
    const fixture = path.join(daemonHome, "settings-example");
    cpSync(path.resolve(packageRoot, "../../plugin-examples/settings"), fixture, {
      recursive: true,
    });
    const entry = path.join(fixture, "index.client.tsx");
    const source = readFileSync(entry, "utf8");
    // Better Paseo's client entry compiles nested bundles with the scoped Function constructor.
    const innerFunction = JSON.stringify("return 'Display'");
    const outerFunction = JSON.stringify(`return new Function(${innerFunction})()`);
    writeFileSync(
      entry,
      source.replace('title: "Display"', `title: new Function(${outerFunction})()`),
    );
    const installed = await client.installDirectoryPlugin(fixture);
    const approval = appFrame.getByTestId("plugin-execution-approval-plugin");
    await approval.filter({ hasText: "settings-example" }).waitFor({ timeout: 15_000 });
    await appFrame.getByTestId("plugin-execution-approval-allow").click();
    await appFrame.evaluate(
      ({ host, plugin }) => {
        const target = `/settings/hosts/${encodeURIComponent(host)}/plugins/${encodeURIComponent(plugin)}`;
        history.pushState({}, "", target);
        window.dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
      },
      { host: serverId, plugin: installed.id },
    );
    await appFrame.getByText("Group agents by", { exact: true }).waitFor({ timeout: 15_000 });
    log("Installed plugin settings rendered after approval");
  } finally {
    await client.close().catch(() => undefined);
  }
}

async function runWorkspaceOpenSpec() {
  log("playwright resolves to", import.meta.resolve("playwright"));

  const password = randomBytes(16).toString("hex");
  const daemonHome = mkdtempSync(path.join(os.tmpdir(), "paseo-vscode-e2e-home-"));
  const workspaceDir = mkdtempSync(path.join(os.tmpdir(), "paseo-vscode-e2e-workspace-"));
  const userDataDir = mkdtempSync(path.join(os.tmpdir(), "paseo-vscode-e2e-user-"));
  const daemon = startDaemon({
    port: daemonPort,
    password,
    home: daemonHome,
    logPrefix: "[vscode-e2e-daemon]",
    environment: {
      NODE_ENV: "development",
      PASEO_NODE_ENV: "development",
    },
  });
  let browser = null;
  let workbench = null;
  let vscodeProcess = null;
  const relevantCspViolations = [];

  try {
    log(`starting password-protected daemon on ${daemon.listen}`);
    await daemon.waitForHealth({ timeoutMs: 30_000 });

    const executable = await downloadAndUnzipVSCode(vscodeVersion);
    vscodeProcess = launchVsCode(executable, {
      cdpPort,
      env: {
        PASEO_VSCODE_ENDPOINT: daemon.listen,
        PASEO_VSCODE_TEST_PASSWORD: password,
      },
      extraArgs: ["--password-store=basic"],
      extraArgsAfterGpu: [
        "--disable-dev-shm-usage",
        ...(runHeadless
          ? ["--headless", "--ozone-platform=headless", "--window-size=1440,900"]
          : []),
      ],
      logLaunch: () =>
        log("launching VS Code", { workspaceDir, cdpPort, daemonListen: daemon.listen }),
      userDataDir,
      workspaceDir,
    });
    const cdpVersion = await waitForCdp(cdpPort, 60_000, {
      errorMessage: (port) => `CDP endpoint did not become ready on port ${port}.`,
    });
    log("CDP ready", cdpVersion.Browser);

    browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
    workbench = await waitForWorkbench(browser, 30_000);
    if (runHeadless) {
      await workbench.setViewportSize({ width: 1440, height: 900 });
    }
    workbench.on("console", (message) => {
      const text = message.text();
      log(`workbench:${message.type()}`, text);
      if (/content security policy|script-src|unsafe-eval/i.test(text)) {
        relevantCspViolations.push(text);
      }
    });
    workbench.on("pageerror", (error) => log("workbench pageerror", error.message));
    workbench.on("response", (response) => {
      if (response.status() >= 400 && /\/(?:_expo|assets)\//.test(response.url())) {
        log("webview asset response", response.status(), response.url());
      }
    });

    await openPaseo(workbench);
    await answerPasswordPrompt(workbench, password, { log });
    const appFrame = await waitForAppFrame(browser, 45_000, { artifactDir });
    const state = await waitForWorkspace(appFrame, 45_000);

    log("workspace-open passed", JSON.stringify(state));

    const initialName = path.basename(workspaceDir);
    await editorTabTitle(workbench, initialName).waitFor({ timeout: 15_000 });
    await runEditingShortcutsProbe(appFrame);
    await screenshot(workbench, "workspace-open-success", { required: true });
    await runRichTranscriptAndFileLinkSpec({
      appFrame,
      password,
      port: daemonPort,
      workbench,
      workspaceDir,
    });
    await editorTabTitle(workbench, initialName).click();
    await runWorkspaceTabTitleSpec({ appFrame, daemonHome, password, workbench, initialName });
    await runPluginSettingsSpec(appFrame, password, daemonHome);
    await editorTabTitle(workbench, "Paseo").waitFor({ timeout: 15_000 });
    if (relevantCspViolations.length > 0) {
      throw new Error(
        `Relevant CSP violations were logged: ${JSON.stringify(relevantCspViolations)}`,
      );
    }
    log("CSP console check passed");
  } catch (error) {
    if (workbench) await screenshot(workbench, "workspace-open-failure");
    writeArtifact("workspace-open-error.txt", error.stack || error.message || String(error));
    throw error;
  } finally {
    await browser?.close().catch(() => undefined);
    await terminateVsCode(vscodeProcess);
    await daemon.terminate();
    rmSync(userDataDir, { recursive: true, force: true });
    rmSync(workspaceDir, { recursive: true, force: true });
    rmSync(daemonHome, { recursive: true, force: true });
  }
}

await runWorkspaceOpenSpec();
