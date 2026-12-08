import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveVscodeAssetUrl } from "./asset-url.web";

afterEach(() => vi.unstubAllGlobals());

describe("VS Code Webview asset URIs", () => {
  it("uses the normalized resource origin and path for Expo chunks and fonts", () => {
    vi.stubGlobal("window", {
      paseoVscode: {
        assetBaseUri: "https://file%2B.vscode-resource.vscode-cdn.net/extension/media/app-dist",
      },
    });

    expect(resolveVscodeAssetUrl("/_expo/static/js/web/html.js")).toBe(
      "https://file+.vscode-resource.vscode-cdn.net/extension/media/app-dist/_expo/static/js/web/html.js",
    );
    expect(resolveVscodeAssetUrl("/assets/font.woff2?version=1")).toBe(
      "https://file+.vscode-resource.vscode-cdn.net/extension/media/app-dist/assets/font.woff2?version=1",
    );
    expect(resolveVscodeAssetUrl("/h/srv/workspace/wks")).toBe("/h/srv/workspace/wks");
  });

  it("retains the standard Expo resource URL outside VS Code", () => {
    vi.stubGlobal("window", {});
    expect(resolveVscodeAssetUrl("/_expo/static/js/web/html.js")).toBe(
      "/_expo/static/js/web/html.js",
    );
  });
});
