import { getIsVscode, isWeb } from "@/constants/platform";

/**
 * Keeps an uncaught error from plugin code from terminating the native app.
 *
 * React Native reports an error thrown out of a press handler, timer, animation frame, or
 * microtask to its global handler as fatal: debug builds show a red screen and release builds
 * terminate. Browsers only log the same error. Paseo names every frame of plugin code with a
 * `paseo-plugin://` source URL, and the global handler logs errors whose stack has such a frame
 * instead of forwarding them as fatal.
 */

type GlobalErrorHandler = (error: unknown, isFatal?: boolean) => void;

/** React Native's `ErrorUtils` global. */
interface GlobalErrorUtils {
  getGlobalHandler(): GlobalErrorHandler;
  setGlobalHandler(handler: GlobalErrorHandler): void;
}

interface PluginInstallation {
  serverId: string;
  pluginId: string;
}

const PLUGIN_SOURCE_SCHEME = "paseo-plugin://";
const PLUGIN_FRAME = /paseo-plugin:\/\/([^\s():]+)/;
// Shared across module instances, so a reloaded module does not wrap the handler again.
const CONTAINING_HANDLER = Symbol.for("paseo.plugins.containingErrorHandler");
const NativeFunction = globalThis.Function;

/**
 * Evaluates a plugin client bundle, an expression that yields its factory.
 *
 * Hermes prints an empty source for code without a source URL, and it does not record where
 * `new Function` code was created. The bundle therefore gets a source URL, and so does code
 * that the bundle compiles with `new Function`, because the bundle sees a `Function` that tags it.
 */
export function evaluatePluginSource(source: string, installation: PluginInstallation): unknown {
  containUncaughtPluginErrors();
  const sourceUrl = pluginSourceUrl(installation, "index.client.js");
  const taggedFunction = createTaggingFunction(pluginSourceUrl(installation, "function.js"));
  if (isWeb && getIsVscode()) {
    const scope = evaluateWithWebviewNonce(`(Function) => (\n${source}\n)`, sourceUrl);
    if (typeof scope !== "function") throw new Error("Invalid plugin client bundle.");
    return scope(taggedFunction);
  }
  const scope = NativeFunction("Function", `return (\n${source}\n);\n//# sourceURL=${sourceUrl}`);
  return scope(taggedFunction);
}

/** The registry calls this only for approved bundles. The Webview CSP permits nonce scripts. */
function evaluateWithWebviewNonce(expression: string, sourceUrl: string): unknown {
  const nonce = document.querySelector<HTMLScriptElement>("script[nonce]")?.nonce;
  if (!nonce) throw new Error("Paseo Webview script nonce is unavailable.");

  const callback = `__paseoPluginFactory_${globalThis.crypto.randomUUID()}`;
  const script = document.createElement("script");
  script.nonce = nonce;
  script.textContent =
    `globalThis[${JSON.stringify(callback)}](() => (\n${expression}\n));\n` +
    `//# sourceURL=${sourceUrl}`;
  const registration: { evaluate?: () => unknown } = {};
  Reflect.set(globalThis, callback, (evaluate: () => unknown) => {
    registration.evaluate = evaluate;
  });
  try {
    document.head.append(script);
  } finally {
    script.remove();
    Reflect.deleteProperty(globalThis, callback);
  }
  if (!registration.evaluate)
    throw new Error("Could not load the plugin client bundle in VS Code.");
  return registration.evaluate();
}

/** Wraps React Native's global error handler once. Errors without a plugin frame pass through. */
export function containUncaughtPluginErrors(
  errorUtils: GlobalErrorUtils | undefined = Reflect.get(globalThis, "ErrorUtils"),
  report: (plugin: string, error: unknown) => void = logUncaughtPluginError,
): void {
  if (!errorUtils) return;
  const previous = errorUtils.getGlobalHandler();
  if (Reflect.get(previous, CONTAINING_HANDLER) === true) return;
  const containing: GlobalErrorHandler = (error, isFatal) => {
    const plugin = findPluginInStack(error);
    if (plugin === null) {
      previous(error, isFatal);
      return;
    }
    report(plugin, error);
  };
  Reflect.set(containing, CONTAINING_HANDLER, true);
  errorUtils.setGlobalHandler(containing);
}

function logUncaughtPluginError(plugin: string, error: unknown): void {
  console.error(`[Plugins] Uncaught error in ${plugin}`, error);
}

function pluginSourceUrl(installation: PluginInstallation, file: string): string {
  return `${PLUGIN_SOURCE_SCHEME}${encodeSegment(installation.serverId)}/${encodeSegment(installation.pluginId)}/${file}`;
}

/** Percent-encodes everything that could end a URL inside a stack frame or a source comment. */
function encodeSegment(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*~]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function createTaggingFunction(sourceUrl: string): FunctionConstructor {
  function PluginFunction(...parameters: string[]) {
    const body = parameters.length > 0 ? String(parameters.pop()) : "";
    if (isWeb && getIsVscode()) {
      // This constructor is provided only to approved plugin bundles. Keep the global CSP intact.
      const scope = evaluateWithWebviewNonce(
        `(Function) => function anonymous(${parameters.join(",")}\n) {\n${body}\n}`,
        sourceUrl,
      );
      if (typeof scope !== "function") throw new Error("Invalid plugin function.");
      return scope(PluginFunction);
    }
    return NativeFunction(...parameters, `${body}\n//# sourceURL=${sourceUrl}`);
  }
  PluginFunction.prototype = NativeFunction.prototype;
  return PluginFunction as unknown as FunctionConstructor;
}

/**
 * The plugin of the innermost `paseo-plugin://` frame: `<server>/<plugin>` for code Paseo
 * evaluated, or the host part of a URL the plugin wrote itself.
 */
function findPluginInStack(error: unknown): string | null {
  if (typeof error !== "object" || error === null) return null;
  const stack: unknown = Reflect.get(error, "stack");
  if (typeof stack !== "string") return null;
  const location = PLUGIN_FRAME.exec(stack)?.[1];
  if (!location) return null;
  const segments = location.split("/");
  if (segments.length > 1) segments.pop();
  return segments.map(decodeSegment).join("/");
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}
