import { getVscodeRuntimeConfig } from "./host";

/** Keep bundle and asset requests below the extension's permitted resource root. */
export function resolveVscodeAssetUrl(requestPath: string): string {
  const baseUri = getVscodeRuntimeConfig()?.assetBaseUri;
  if (!baseUri || !/^\/(?:_expo|assets)\//.test(requestPath)) return requestPath;
  const root = new URL(`${baseUri.replace(/\/+$/, "")}/`);
  const resolved = new URL(requestPath.slice(1), root);
  return resolved.href.startsWith(root.href) ? resolved.href : requestPath;
}

/** Metro calls this for imported chunks. The app router keeps the webview's own origin. */
export function buildUrlForBundle(path: string): string {
  return resolveVscodeAssetUrl(path);
}
