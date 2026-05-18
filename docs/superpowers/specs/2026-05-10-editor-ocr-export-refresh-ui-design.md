# Design: Link Handling, OCR, Word Export, Sidebar Refresh, UI Simplify

## Overview
Improve reliability and usability by preventing external link navigation from hijacking the app, add OCR via existing OpenAI-compatible APIs, add Word (DOCX) export without external CLI, and streamline sidebar panels with refresh controls and lighter UI.

## Goals
- External links (http/https) open in system browser without black screen.
- OCR uses existing API endpoint and supports file pick, paste, and drag-drop.
- Export current note to DOCX with no external CLI dependencies.
- Sidebar panels (files/graph/memory/AI) have refresh or clear actions.
- UI becomes more compact by moving rare actions into a secondary menu.

## Non-goals
- No full UI redesign or theme overhaul.
- No OCR accuracy tuning beyond prompt and model selection.
- No pandoc or other external binary dependencies.

## Scope
1) Link handling fixes in renderer and main process.
2) OCR flow in AI panel using existing OpenAI-compatible API.
3) Word export from current document HTML.
4) Sidebar refresh controls and a lightweight secondary menu.

## UX Summary
- Clicking external URLs in preview opens system browser; app stays on current note.
- AI panel adds an OCR action; image input via file picker, paste, or drag-drop into AI panel.
- Export Word appears in File menu and in a secondary sidebar menu.
- Graph and Memory panels get refresh actions; AI panel gets clear/refresh output.
- Small spacing and control size reductions in sidebar to reduce clutter.

## Technical Design

### 1) External Link Handling
**Renderer**
- Add a document-level click handler that detects anchor clicks.
- If href is http/https/mailto, prevent default and invoke IPC to open external.
- Allow in-page anchors (href starting with '#').

**Main**
- Add IPC handler `open-external` that calls `shell.openExternal(url)`.
- Add `webContents.on('will-navigate', ...)` to block any non-file navigation and open external instead.
- Add `setWindowOpenHandler` to block new windows and open external for http/https.

### 2) OCR via Existing API
**UI**
- Add OCR button in AI actions.
- Add a compact OCR input area: file picker + drag/paste hint (panel-only).

**Flow**
- Read image as base64.
- Call OpenAI-compatible `/chat/completions` with a prompt and an image message.
- Display result in existing AI output area with insert/replace/copy actions.

**Prompt (default)**
- Extract all visible text, preserve line breaks where sensible, output only recognized text.

**Compatibility**
- Works with LM Studio or any provider that accepts image content in chat messages.
- If provider rejects image input, show a clear error and suggest switching models.

### 3) Word Export
**HTML Source**
- Use `vditor.getHTML()` to produce HTML for the current note.

**DOCX Generation**
- Use a pure JS HTML-to-DOCX library (no CLI). Preferred: `html-to-docx` in the main process.
- Renderer sends HTML to main via IPC; main generates DOCX buffer and writes to disk.

**Save**
- Use save dialog with `.docx` default, then show item in folder.

### 4) Sidebar Refresh + Secondary Menu + UI Simplify
**Refresh**
- Files: keep existing refresh button.
- Graph: add refresh button to re-run render/layout.
- Memory: add refresh button to re-scan notes.
- AI: add clear output action.

**Secondary Menu**
- Add a compact "More" menu in sidebar header (three dots).
- Include: Export Word, Export PDF, OCR (if not in primary actions), and Theme switch shortcuts.

**Simplify**
- Reduce sidebar padding and button sizes slightly.
- Remove duplicated labels where icons suffice; keep tooltips.

## Data Flow
- Link click -> renderer intercept -> IPC `open-external` -> main `shell.openExternal`.
- OCR -> image base64 -> AI request -> AI output panel.
- Word export -> renderer HTML -> IPC to main -> DOCX buffer -> save dialog -> write file.

## Error Handling
- Link open failures show toast/status message.
- OCR failures show provider-specific error text; no crash.
- DOCX generation errors surface as modal error dialog.

## Testing Plan (Manual)
- Click external link (e.g., https://bing.com) in preview: opens default browser, app does not navigate.
- OCR: paste image into AI panel, run OCR, verify output appears.
- OCR: drag-drop image into AI panel, verify output appears.
- Export Word: file saved and opens in Word with readable formatting.
- Graph refresh: button re-layouts graph.
- Memory refresh: button re-reads notes and updates counts.

## Open Questions (Resolved)
- OCR uses existing API and supports file pick + paste + drag-drop.
- Use minimal UI changes and move rarely-used actions to a secondary menu.
