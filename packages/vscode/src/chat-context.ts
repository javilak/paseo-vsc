import * as vscode from "vscode";
import { createEventEnvelope } from "./webview/messaging";

export function readChatContext(resource?: vscode.Uri): string | undefined {
  const editor = vscode.window.activeTextEditor;
  const uri = resource ?? editor?.document.uri;
  if (!uri) return;
  const path = vscode.workspace.asRelativePath(uri);
  if (!editor || editor.document.uri.toString() !== uri.toString()) return path;

  const selections = editor.selections.filter((selection) => !selection.isEmpty);
  if (!selections.length) return path;
  return selections
    .map((selection) => {
      const text = editor.document.getText(selection);
      const first = selection.start.line + 1;
      // A selection ending at column zero excludes the last line.
      const last = selection.end.line + (selection.end.character === 0 ? 0 : 1);
      const lines = first === last ? `${first}` : `${first}-${last}`;
      let fence = "```";
      for (const match of text.matchAll(/`{3,}/g)) {
        if (match[0].length >= fence.length) fence = match[0] + "`";
      }
      return `${path}:${lines}\n${fence}\n${text}${text.endsWith("\n") ? "" : "\n"}${fence}`;
    })
    .join("\n\n");
}

// A newly revealed webview can still be connecting or restoring its workspace.
export class ChatTarget implements vscode.Disposable {
  private ready = false;
  private pending: string[] = [];
  private timer?: NodeJS.Timeout;
  private readonly listener: vscode.Disposable;

  constructor(readonly view: vscode.WebviewPanel | vscode.WebviewView) {
    this.listener = view.webview.onDidReceiveMessage((message) => {
      if (message?.kind !== "paseo-composer-ready") return;
      this.ready = message.ready === true;
      if (this.ready) void this.flush();
    });
  }

  add(text: string) {
    this.pending.push(text);
    if (this.ready) {
      void this.flush();
    } else if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.pending = [];
        void vscode.window.showWarningMessage("请打开可编辑的 Paseo 聊天后重试。");
      }, 30000);
    }
  }

  private async flush() {
    if (!this.pending.length) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    const text = this.pending.join("\n\n");
    this.pending = [];
    const webview = this.view.webview;
    const send = webview.postMessage.bind(webview);
    const sent = await Promise.resolve(send(createEventEnvelope("vscode-add-to-chat", text))).catch(
      () => false,
    );
    if (!sent) void vscode.window.showWarningMessage("未能添加到 Paseo 聊天，请重试。");
  }

  dispose() {
    clearTimeout(this.timer);
    this.listener.dispose();
  }
}
