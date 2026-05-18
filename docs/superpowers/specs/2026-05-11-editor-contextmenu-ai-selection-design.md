# Editor Context Menu: Send Selection To AI (Design)

Date: 2026-05-11

## Goal

Add an editor-only, native (Electron) right-click context menu that can send the current text selection to the existing AI chat panel with one click:

- Summarize
- Rewrite
- Translate (to Chinese)
- Extract key points

The action should not modify the note content. It should append a user message to the AI chat and trigger the existing request flow.

## Non-Goals

- No in-page custom menu styling.
- No "replace selection" / "insert at cursor" workflows.
- No global context menu override outside the editor area.
- No changes to AI model settings or prompt presets.

## Constraints / Decisions

- Use Electron native context menu (Menu.popup), implemented in the main process.
- Trigger only in editor area:
  - Left: Vditor `sv` editor (contenteditable pre: `vditor.vditor.sv.element`)
  - Right: preview (`.vditor-preview`)
- Do not auto-switch sidebar panel to AI.
- If selection is too long, truncate and send.

## UX

### When user right-clicks in editor area

- If there is a non-empty selection (after trim), show a context menu with 4 items.
- If selection is empty, do not intercept (allow default context menu).

### Menu items (Chinese)

- AI: 总结选中内容
- AI: 改写选中内容
- AI: 翻译为中文
- AI: 提炼要点

## Data Flow

### Renderer

1. On `contextmenu` inside editor/preview, capture selection text.
2. If selection is empty after trimming, return and do nothing.
3. Call `ipcRenderer.invoke('editor-context-menu', { selection })`.
4. On `ipcRenderer.on('ai-from-selection', ...)`:
   - Build a prompt template based on action.
   - Apply truncation to the selection.
   - Call existing `sendAIChat(prompt)`.

### Main

1. `ipcMain.handle('editor-context-menu', (event, { selection }) => { ... })`
2. Build menu template; on click, `event.sender.send('ai-from-selection', { action, selection })`.
3. `Menu.popup({ window: BrowserWindow.fromWebContents(event.sender) })`.

## Prompt Templates

- summarize:
  - `请总结以下内容，输出要点：\n\n${selection}`
- rewrite:
  - `请在不改变含义的前提下改写以下内容，使其更清晰：\n\n${selection}`
- translate_zh:
  - `把以下内容翻译成中文，只输出译文：\n\n${selection}`
- keypoints:
  - `请提炼以下内容的关键要点（条目化）：\n\n${selection}`

## Truncation

- Apply `trim()`.
- If selection length exceeds `MAX_SELECTION_CHARS` (default 8000):
  - Keep prefix up to limit.
  - Append `\n\n[...truncated]`.

## Error Handling

- If AI request fails, existing chat flow already writes an error message.
- If IPC fails, log to console and do nothing else.

## Testing / Verification

Manual verification:

1. Select text in sv editor, right click, choose each item; confirm:
   - A new user message appears in AI chat with the correct prompt.
   - The request runs and outputs an assistant response.
   - The sidebar panel does not auto-switch.
2. Select text in preview, right click, same checks.
3. Right click with no selection inside editor: default context menu still appears.
4. Right click outside editor (file tree, AI panel, etc.): unchanged.
5. Very large selection: prompt includes truncation marker and request still runs.
