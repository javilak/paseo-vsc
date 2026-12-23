# Changelog

## 0.22.4

- Embed the Paseo 0.22.4 web app and connect to the existing daemon through the VS Code extension host.

## 0.21.6

- Embed the Paseo 0.21.6 web app.
- Add selected code, including unsaved edits and line numbers, or a file path to the chat draft from the editor or Explorer context menu.
- Open chat and workspace Markdown file links in the active VS Code editor group.

## 0.21.3

- Embed the Paseo 0.21.3 web app and adapt the workspace layout for narrow VS Code panels.

## 0.20.3

- Embed the Paseo 0.20.3 web app.
- Show the active Paseo workspace name in the VS Code editor tab.
- Load approved client plugins and their settings in the VS Code Webview.

## 0.20.2

- Embed the Paseo 0.20.2 web app and retain workspace, editor, and file drop integration with VS Code.
- Use VS Code to update the daemon password and retry protected connections.

## 0.1.0

Initial public (unofficial) release.

- Chat with and manage local AI coding agents (Claude Code, Codex, GitHub
  Copilot, OpenCode, Pi) inside VS Code.
- Auto-opens the Paseo workspace matching the current folder, including the exact
  git worktree when a worktree directory is opened.
- Drag files from the Explorer or OS file manager into chat; hold **Shift** while
  dropping to insert them as `@`-mentions.
