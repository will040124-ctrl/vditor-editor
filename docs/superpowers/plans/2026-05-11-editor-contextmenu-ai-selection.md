# Editor Context Menu: Send Selection To AI Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** In the editor area only, right-click shows a native menu that sends the selected text to the AI chat as a prompt (Summarize/Rewrite/Translate to Chinese/Extract key points). Do not switch panels. If selection is too long, truncate and send.

**Architecture:** Renderer captures right-click in Vditor sv editor or preview, reads selection text, requests main process to show `Menu.popup`. Main sends back the chosen action + selection to renderer. Renderer builds prompt and calls existing `sendAIChat(prompt)`.

**Tech Stack:** Electron (main/renderer IPC), Vditor (sv editor), vanilla JS.

---

## File Map

**Modify**
- `C:\Users\Will\Desktop\vditor-editor\main.js`
  - Add an IPC handler to open an Electron `Menu` for selection actions and send the chosen action back.
- `C:\Users\Will\Desktop\vditor-editor\renderer.js`
  - Add editor-only `contextmenu` listener.
  - Add listener for `ai-from-selection` messages and map them to prompt templates.

---

### Task 1: Main Process Context Menu IPC

**Files:**
- Modify: `C:\Users\Will\Desktop\vditor-editor\main.js`

- [ ] **Step 1: Add an ipcMain handler that pops a context menu**

Add near other `ipcMain.handle(...)` registrations (or create a new section):

```js
ipcMain.handle('editor-context-menu', async (event, payload) => {
  const selection = String(payload?.selection || '').trim();
  if (!selection) return;

  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return;

  const send = (action) => {
    // Send the original selection back so the renderer is the single source of truth
    // for prompt building + truncation.
    event.sender.send('ai-from-selection', { action, selection });
  };

  const menu = Menu.buildFromTemplate([
    { label: 'AI: 总结选中内容', click: () => send('summarize') },
    { label: 'AI: 改写选中内容', click: () => send('rewrite') },
    { label: 'AI: 翻译为中文', click: () => send('translate_zh') },
    { label: 'AI: 提炼要点', click: () => send('keypoints') },
  ]);

  menu.popup({ window: win });
});
```

- [ ] **Step 2: Manual verification (no selection)**

Run the app, right-click in the editor area with no selection.

Expected:
- No crash.
- No new menu from our handler (renderer should not call IPC without selection; verified in Task 2).

---

### Task 2: Renderer Editor-Only Context Menu Trigger

**Files:**
- Modify: `C:\Users\Will\Desktop\vditor-editor\renderer.js`

- [ ] **Step 1: Add a helper to detect editor-area right clicks**

Add helpers near other UI helpers:

```js
function isInEditorArea(target) {
  if (!target) return false;
  // sv editor is a <pre class="vditor-sv vditor-reset">
  const inSV = !!target.closest?.('.vditor-sv');
  const inPreview = !!target.closest?.('.vditor-preview');
  return inSV || inPreview;
}

function getSelectionText() {
  try {
    return (window.getSelection()?.toString() || '').trim();
  } catch (e) {
    return '';
  }
}
```

- [ ] **Step 2: Register a capture-phase contextmenu listener**

In `initEvents()` (or after DOMContentLoaded) add:

```js
document.addEventListener('contextmenu', (e) => {
  if (!isInEditorArea(e.target)) return;
  const sel = getSelectionText();
  if (!sel) return; // keep default menu
  e.preventDefault();
  ipcRenderer.invoke('editor-context-menu', { selection: sel });
}, true);
```

Expected:
- Only editor/preview area is intercepted.
- No selection => default right-click menu remains.

- [ ] **Step 3: Manual verification (scope)**

1. Right-click file tree: default menu unchanged.
2. Right-click AI panel: default menu unchanged.
3. Right-click sv editor with selection: native menu appears.

---

### Task 3: Renderer Action Handler -> Prompt -> sendAIChat

**Files:**
- Modify: `C:\Users\Will\Desktop\vditor-editor\renderer.js`

- [ ] **Step 1: Add truncation helper**

Add constant and function:

```js
const MAX_SELECTION_CHARS = 8000;

function truncateSelection(sel) {
  const s = String(sel || '').trim();
  if (s.length <= MAX_SELECTION_CHARS) return s;
  return s.slice(0, MAX_SELECTION_CHARS) + '\n\n[...truncated]';
}
```

- [ ] **Step 2: Add the IPC listener that maps actions to prompts**

Register once (near `initEvents()`):

```js
ipcRenderer.on('ai-from-selection', (e, payload) => {
  const action = payload?.action;
  const selection = truncateSelection(payload?.selection);
  if (!selection) return;

  let prompt = '';
  if (action === 'summarize') {
    prompt = `请总结以下内容，输出要点：\n\n${selection}`;
  } else if (action === 'rewrite') {
    prompt = `请在不改变含义的前提下改写以下内容，使其更清晰：\n\n${selection}`;
  } else if (action === 'translate_zh') {
    prompt = `把以下内容翻译成中文，只输出译文：\n\n${selection}`;
  } else if (action === 'keypoints') {
    prompt = `请提炼以下内容的关键要点（条目化）：\n\n${selection}`;
  } else {
    return;
  }

  // Requirement: do NOT auto-switch panel.
  sendAIChat(prompt);
});
```

- [ ] **Step 3: Manual verification (end-to-end)**

1. Select text in sv editor.
2. Right click -> choose each menu item.
3. Expected:
   - AI chat receives a new user message that contains the prompt + selected text.
   - AI request runs and produces assistant output.
   - Sidebar panel does not switch automatically.

---

### Task 4: Hardening & Edge Cases

**Files:**
- Modify: `C:\Users\Will\Desktop\vditor-editor\renderer.js`
- Modify: `C:\Users\Will\Desktop\vditor-editor\main.js`

- [ ] **Step 1: Guard against missing window/webContents**

Confirm main handler returns safely if `BrowserWindow.fromWebContents` returns null.

- [ ] **Step 2: Guard against rapid repeated clicks**

No special handling needed (existing `sendAIChat` already blocks if in-flight). Confirm menu clicks during in-flight do not crash.

- [ ] **Step 3: Verify truncation**

Create a very large selection (> 8000 chars) and run any action.

Expected:
- Prompt includes `[...truncated]` marker.
- Request still runs.

---

## Plan Self-Review

- Spec coverage:
  - Native menu: Task 1
  - Editor-only scope: Task 2
  - 4 actions + prompt templates: Task 3
  - No panel switch: Task 3 explicitly
  - Truncate: Task 3
- Placeholder scan:
  - No TODO/TBD; menu labels and max length are concrete.
- Consistency:
  - IPC names: `editor-context-menu` and `ai-from-selection` are used consistently.
