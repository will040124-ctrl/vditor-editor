// All Node-process access goes through the preload bridge (window.api).
const path = window.api.path;

let vditor;
let currentTheme = 'light';
let autoSaveTimer = null;
let currentFolder = null;
let allFiles = [];
let vaultPath = null;
let _pendingFileOpen = null; // buffered file-open before Vditor is ready

// Performance optimizations
let updateTimer = null;
let isSwitching = false;
let lastContent = '';

const MAX_SELECTION_CHARS = 8000;

// Unified settings
const DEFAULT_SETTINGS = {
  theme: 'light',
  autoSaveInterval: 30,
  largeFileThreshold: 50,
  pollInterval: 3,
  maxRecentFiles: 15,
  searchIndexTTL: 60,
  lineNumbers: false,
  spellcheck: false,
  editorBgColor: null,
  editorBgImage: null,
  editorBgStrength: 30,
  aiProvider: '',
  aiEndpoint: '',
  aiApiKey: '',
  aiModel: '',
  aiUseSelection: true,
  aiUseNote: false,
  aiSystemPrompt: '',
  aiTemplates: null,
  aiTemplatesCollapsed: false,
};
let CONFIG = { ...DEFAULT_SETTINGS };

function loadSettings() {
  try {
    const raw = localStorage.getItem('vditor-settings');
    if (raw) {
      const parsed = JSON.parse(raw);
      CONFIG = { ...DEFAULT_SETTINGS, ...parsed };
    }
  } catch (e) {
    CONFIG = { ...DEFAULT_SETTINGS };
  }
}

function saveSettings() {
  try {
    localStorage.setItem('vditor-settings', JSON.stringify(CONFIG));
  } catch (e) {}
}

function setSetting(key, value) {
  CONFIG[key] = value;
  saveSettings();
}

function truncateSelection(sel) {
  const s = String(sel || '').trim();
  if (!s) return '';
  if (s.length <= MAX_SELECTION_CHARS) return s;
  return s.slice(0, MAX_SELECTION_CHARS).trimEnd() + '\n\n[...truncated]';
}

const tabs = new Map();
let activeTabId = 'untitled';

// Theme map
const themeMap = {
  light:    { vditor: 'classic', content: 'light' },
  dark:     { vditor: 'dark',    content: 'dark'  },
  sepia:    { vditor: 'classic', content: 'light' },
  nord:     { vditor: 'dark',    content: 'dark'  },
  rosepine: { vditor: 'dark',    content: 'dark'  }
};

const titleBarTheme = {
  light:    { bg: '#f5f5f7', fg: '#1d1d1f' },
  dark:     { bg: '#1e1e1e', fg: '#f5f5f7' },
  sepia:    { bg: '#f4ecd8', fg: '#5c4b37' },
  nord:     { bg: '#2e3440', fg: '#eceff4' },
  rosepine: { bg: '#191724', fg: '#e0def4' }
};

function isInEditorArea(target) {
  const el = target && (target.nodeType === 1 ? target : target.parentElement);
  if (!el || !el.closest) return false;
  return !!el.closest('.vditor-sv, .vditor-wysiwyg, .vditor-preview');
}

function getSelectionText() {
  try {
    return window.getSelection()?.toString().trim() || '';
  } catch (e) {
    return '';
  }
}

window.api.on('ai-from-selection', (payload) => {
  const selection = truncateSelection(payload?.selection);
  if (!selection) return;

  const action = payload?.action;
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

  sendAIChat(prompt);
});

document.addEventListener('DOMContentLoaded', async () => {
  // Record splash start time for minimum display duration
  const splash = document.getElementById('splash');
  if (splash) splash._startTime = performance.now();

  loadSettings();
  loadSavedTheme();
  loadRecentFiles();
  applyEditorBackground(loadEditorBackground());
  applyEditorBackgroundStrength(loadEditorBackgroundStrength());

  // Traffic light window controls
  document.querySelector('.traffic-light.close')?.addEventListener('click', () => window.api.invoke('window-close'));
  document.querySelector('.traffic-light.minimize')?.addEventListener('click', () => window.api.invoke('window-minimize'));
  document.querySelector('.traffic-light.maximize')?.addEventListener('click', () => window.api.invoke('window-toggle-fullscreen'));

  // Double-click titlebar to maximize/restore
  const titlebar = document.querySelector('.titlebar');
  titlebar?.addEventListener('dblclick', (e) => {
    if (e.target.closest('.traffic-lights') || e.target.closest('.menu-bar')) return;
    window.api.invoke('window-toggle-maximize');
  });

  // Frameless window edge resize
  let _resizeDir = null;
  document.querySelectorAll('.resize-handle').forEach(h => {
    h.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      let dir = '';
      if (h.classList.contains('top')) dir += 'n';
      if (h.classList.contains('bottom')) dir += 's';
      if (h.classList.contains('left')) dir += 'w';
      if (h.classList.contains('right')) dir += 'e';
      _resizeDir = dir;
      window.api.invoke('resize-start', dir);
    });
  });
  document.addEventListener('mouseup', () => {
    if (_resizeDir) { window.api.invoke('resize-end'); _resizeDir = null; }
  });

  // Sidebar resize handle
  let _sidebarResizing = false;
  let _sidebarStartX = 0;
  let _sidebarStartWidth = 240;
  const sidebarHandle = document.getElementById('sidebarResizeHandle');
  const sidebarEl = document.getElementById('sidebar');
  // Restore saved sidebar width
  const savedSidebarWidth = localStorage.getItem('sidebar-width');
  if (savedSidebarWidth && sidebarEl) {
    sidebarEl.style.width = savedSidebarWidth + 'px';
  }
  if (sidebarHandle && sidebarEl) {
    sidebarHandle.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      _sidebarResizing = true;
      _sidebarStartX = e.clientX;
      _sidebarStartWidth = sidebarEl.offsetWidth;
      sidebarHandle.classList.add('dragging');
    });
  }
  document.addEventListener('mousemove', (e) => {
    if (!_sidebarResizing || !sidebarEl) return;
    const newWidth = Math.max(180, Math.min(420, _sidebarStartWidth + (e.clientX - _sidebarStartX)));
    sidebarEl.style.width = newWidth + 'px';
  });
  document.addEventListener('mouseup', () => {
    if (_sidebarResizing) {
      _sidebarResizing = false;
      if (sidebarHandle) sidebarHandle.classList.remove('dragging');
      if (sidebarEl) localStorage.setItem('sidebar-width', sidebarEl.offsetWidth);
    }
  });

  // Splash is visible by default (CSS handles display)

  // Set up IPC listeners BEFORE Vditor init, so file-opened from main process isn't lost
  initEvents();
  initDragDrop();

  // Check if launched with a file to open
  const pending = await window.api.invoke('get-pending-file');
  if (pending && pending.content) {
    _pendingFileOpen = { content: pending.content, filePath: pending.filePath };
  }

  // Start Vditor immediately — splash and editor load concurrently
  await initVditorAsync();

  // Apply spellcheck setting after Vditor is ready
  if (CONFIG.spellcheck) {
    const editor = document.getElementById('vditor');
    if (editor) {
      const inputs = editor.querySelectorAll('textarea, input');
      inputs.forEach(inp => inp.setAttribute('spellcheck', 'true'));
    }
  }

  // Defer folder loading until the browser is idle
  requestIdleCallback(() => {
    const saved = loadSavedVaultPath();
    if (saved) { vaultPath = saved; loadFolder(saved); }
  }, { timeout: 2000 });

  // Start autoSave only after the first user interaction
  document.addEventListener('click', startAutoSave, { once: true });
  document.addEventListener('keydown', startAutoSave, { once: true });

  // Fallback: hide splash after 5 seconds if something goes wrong
  setTimeout(() => hideSplash(), 5000);
});

function initVditorAsync() {
  return new Promise((resolve) => {
    const t = themeMap[currentTheme];
    vditor = new Vditor('vditor', {
      height: '100%',
      width: '100%',
      mode: 'sv',
      placeholder: `开始书写...\n\n使用 [[笔记名]] 创建双向链接\n例如：这是一个 [[相关笔记]] 的引用`,
      theme: t.vditor,
      contentTheme: `https://cdn.jsdelivr.net/npm/vditor/dist/css/content-theme/${t.content}.css`,
      icon: 'material',
      toolbar: [
        'headings', 'bold', 'italic', 'strike', 'link',
        '|', 'list', 'ordered-list', 'check', 'outdent', 'indent',
        '|', 'quote', 'line', 'code', 'inline-code', 'insert-before', 'insert-after',
        '|', 'table', 'upload', 'mindmap', '|', 'undo', 'redo', 'mermaid',
        '|', 'fullscreen', 'edit-mode',
        {
          name: 'more',
          toolbar: ['both', 'code-theme', 'content-theme', 'export', 'outline', 'preview', 'help']
        }
      ],
      cache: { enable: false },
      upload: {
        accept: 'image/png,image/jpeg,image/gif,image/webp,image/bmp',
        handler: async (files) => {
          const result = { msg: '', code: 0, data: { errFiles: [], succMap: {} } };
          for (const file of Array.from(files)) {
            try {
              const buf = await file.arrayBuffer();
              const base64 = window.api.bufferToBase64(buf);
              const savedPath = await window.api.invoke('save-image', base64, file.name);
              if (savedPath) {
                result.data.succMap[file.name] = 'file:///' + savedPath.replace(/\\/g, '/');
              } else {
                result.data.errFiles.push(file.name);
              }
            } catch (e) {
              result.data.errFiles.push(file.name);
            }
          }
          return result;
        }
      },
      preview: {
        delay: 200,
        maxWidth: 800,
        hljs: { enable: true, lineNumber: false, style: 'github' },
        math: { engine: 'KaTeX', inlineDigit: true },
        markdown: { toc: true, mark: true, footnotes: true, autoSpace: true, sanitize: false, mindmap: true, mermaid: true, flowchart: true },
        scroll: {
          enable: true,
          position: 'editor'
        }
      },
      outline: { enable: false, position: 'left' },
      typewriterMode: true,
      input: (value) => updateStatus(),
      after: () => {
        if (_pendingFileOpen) {
          // Open queued file directly — don't create untitled tab first
          const p = _pendingFileOpen;
          _pendingFileOpen = null;
          createTab(p.filePath, path.basename(p.filePath), p.content);
        } else {
          createTab('untitled', '未命名', '');
        }
        hideSplash();
        setTimeout(() => renderOutline(), 100);
        resolve();
      }
    });
  });
}

function initEvents() {
  window.api.on('new-file', createNewFile);
  window.api.on('file-opened', (c, p) => {
    if (vditor) return handleFileOpen(c, p);
    _pendingFileOpen = { content: c, filePath: p };
  });
  window.api.on('open-folder', (p) => loadFolder(p));
  window.api.on('save-file', saveFile);
  window.api.on('save-file-as', saveFileAs);
  window.api.on('show-find', () => openFindBar(false));
  window.api.on('show-replace', () => openFindBar(true));
  window.api.on('toggle-theme', () => {
    const themes = ['light', 'dark', 'sepia', 'nord', 'rosepine'];
    const idx = themes.indexOf(currentTheme);
    setTheme(themes[(idx + 1) % themes.length]);
  });
  window.api.on('toggle-sidebar', toggleSidebar);
  window.api.on('switch-panel', (panel) => switchSidebarPanel(panel));
  window.api.on('export-word', exportWord);
  window.api.on('export-pdf', exportPDF);
  window.api.on('vault-changed', (p) => {
    vaultPath = p;
    loadFolder(vaultPath);
  });
  window.api.on('open-pdf-viewer', openPDFViewer);
  window.api.on('import-word', (content, filePath) => {
    if (!content) return;
    if (vditor) {
      const id = `imported-${Date.now()}`;
      createTab(id, path.basename(filePath), content);
      flashStatus('Word 文档已导入');
    } else {
      _pendingFileOpen = { content, filePath };
    }
  });

  // Capture-phase paste handler — fires before Vditor's own handler to avoid conflict
  document.addEventListener('paste', handlePaste, true);

  // Editor-only context menu (selection-only) — keep other areas unchanged
  document.addEventListener('contextmenu', (e) => {
    if (!isInEditorArea(e.target)) return;
    const sel = getSelectionText();
    if (!sel) return;
    e.preventDefault();
    window.api.invoke('editor-context-menu', { selection: sel });
  }, true);

  // Intercept external link clicks to prevent black screen
  document.addEventListener('click', (e) => {
    const anchor = e.target.closest('a');
    if (!anchor) return;
    const href = anchor.getAttribute('href') || '';
    if (/^https?:\/\//.test(href) || /^mailto:/.test(href)) {
      e.preventDefault();
      e.stopPropagation();
      window.api.invoke('open-external', href);
    }
  });

  // Close AI "+" dropdown when clicking outside
  document.addEventListener('click', (e) => {
    const dropdown = document.querySelector('.ai-actions-dropdown.open');
    if (dropdown && !dropdown.contains(e.target)) {
      dropdown.classList.remove('open');
    }
  });

  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); saveFile(); }
    if ((e.ctrlKey || e.metaKey) && e.key === 'n') { e.preventDefault(); createNewFile(); }
    if ((e.ctrlKey || e.metaKey) && e.key === 'b') { e.preventDefault(); toggleSidebar(); }
    if ((e.ctrlKey || e.metaKey) && e.key === 'w') { e.preventDefault(); closeTab(activeTabId); }
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'p') {
      e.preventDefault();
      e.stopPropagation();
      openPalette('command');
    }
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      e.stopPropagation();
      openPalette('search');
    }
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'g') {
      e.preventDefault();
      e.stopPropagation();
      openPalette('heading');
    }
    if ((e.ctrlKey || e.metaKey) && e.key === ',') {
      e.preventDefault();
      e.stopPropagation();
      openSettingsPanel();
    }
    if (e.key === 'Escape') {
      const settingsOverlay = document.getElementById('settingsOverlay');
      if (settingsOverlay?.classList.contains('open')) {
        closeSettingsPanel();
        return;
      }
      closeFindBar();
    }
  });

  initFileTreeKeyboard();
}

// --- Theme ---

function loadSavedTheme() {
  try {
    const saved = localStorage.getItem('vditor-theme');
    if (saved && themeMap[saved]) currentTheme = saved;
    else if (CONFIG.theme && themeMap[CONFIG.theme]) currentTheme = CONFIG.theme;
  } catch (e) {}
  document.body.setAttribute('data-theme', currentTheme);
  updateThemeUI();
}

function setTheme(name) {
  if (!themeMap[name]) return;
  if (name === currentTheme) return;

  const apply = () => {
    currentTheme = name;
    CONFIG.theme = name;
    document.body.setAttribute('data-theme', name);
    localStorage.setItem('vditor-theme', name);
    saveSettings();
    const t = themeMap[name];
    if (vditor) {
      vditor.setTheme(t.vditor, t.content, t.vditor);
    }
    updateThemeUI();
  };

  // Use View Transitions API for a buttery cross-fade when supported (Chromium 111+).
  if (document.startViewTransition) {
    document.startViewTransition(() => apply());
  } else {
    apply();
  }
}

function updateThemeUI() {
  document.querySelectorAll('.theme-option').forEach(el => {
    el.classList.toggle('active', el.dataset.theme === currentTheme);
  });
  // Sync title bar overlay with theme
  const tb = titleBarTheme[currentTheme];
  if (tb) window.api.send('set-titlebar-colors', tb);
}

// --- Tabs ---

function createTab(id, title, content) {
  const isUntitled = id.startsWith('untitled');
  tabs.set(id, { title, content, filePath: isUntitled ? null : id, modified: false });
  
  // Only cache real file paths
  if (!isUntitled) {
    filePathIndex.set(id, id);
  }
  
  renderTabs();
  switchTab(id);
}

function renderTabs() {
  const bar = document.getElementById('tabBar');
  const existingTabs = bar.querySelectorAll('.tab');

  // Rebuild if count changed OR any DOM id is stale (tab was replaced)
  const hasStaleId = Array.from(existingTabs).some(el => !tabs.has(el.dataset.id));
  if (existingTabs.length !== tabs.size || hasStaleId) {
    bar.innerHTML = '';
    const fragment = document.createDocumentFragment();

    tabs.forEach((tab, id) => {
      const el = document.createElement('div');
      el.className = 'tab';
      el.dataset.id = id;
      el.innerHTML = '<span class="tab-name"></span><span class="tab-dirty-dot"></span><span class="tab-close"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></span>';

      el.addEventListener('click', (e) => {
        if (!e.target.classList.contains('tab-close')) switchTab(id);
      });
      el.querySelector('.tab-close').addEventListener('click', (e) => {
        e.stopPropagation();
        closeTab(id);
      });
      fragment.appendChild(el);
    });
    bar.appendChild(fragment);
  }

  // Update tab states efficiently
  const tabElements = bar.querySelectorAll('.tab');
  for (let i = 0; i < tabElements.length; i++) {
    const el = tabElements[i];
    const id = el.dataset.id;
    const tab = tabs.get(id);
    if (tab) {
      const isActive = id === activeTabId;
      if (el.classList.contains('active') !== isActive) {
        el.classList.toggle('active', isActive);
      }
      el.classList.toggle('dirty', !!tab.modified);
      const nameEl = el.querySelector('.tab-name');
      if (nameEl.textContent !== tab.title) {
        nameEl.textContent = tab.title;
      }
    }
  }
}

function switchTab(id) {
  if (isSwitching || id === activeTabId) return;
  isSwitching = true;

  // Save current content + scroll
  if (activeTabId && vditor) {
    const cur = tabs.get(activeTabId);
    if (cur) {
      cur.content = vditor.getValue();
      cur._scroll = {
        sv: document.querySelector('.vditor-sv')?.scrollTop || 0,
        preview: document.querySelector('.vditor-preview')?.scrollTop || 0
      };
    }
  }

  activeTabId = id;
  const tab = tabs.get(id);

  if (tab && vditor) {
    lastContent = tab.content || '';
    const container = document.querySelector('.editor-container');

    // Fast path: if editor already has this content, skip setValue
    const currentEditorValue = vditor.getValue();
    const needsSetValue = currentEditorValue !== lastContent;

    if (needsSetValue && container) {
      container.style.opacity = '0.65';
    }

    updateTitle(tab);
    renderTabs();

    // Release lock immediately so input/status updates aren't blocked
    isSwitching = false;

    if (needsSetValue) {
      // Use rAF to ensure dim paint happens before setValue blocks the thread
      requestAnimationFrame(() => {
        vditor.setValue(lastContent);

        // Defer outline render until browser is idle
        if (isOutlinePanelVisible()) {
          if (window.requestIdleCallback) {
            requestIdleCallback(() => { try { renderOutline(); } catch (e) {} }, { timeout: 500 });
          } else {
            setTimeout(() => { try { renderOutline(); } catch (e) {} }, 200);
          }
        }

        // Restore opacity and scroll on next paint
        requestAnimationFrame(() => {
          if (tab._scroll) {
            const sv = document.querySelector('.vditor-sv');
            if (sv) sv.scrollTop = tab._scroll.sv;
            const preview = document.querySelector('.vditor-preview');
            if (preview) preview.scrollTop = tab._scroll.preview || 0;
          }
          if (container) {
            container.style.opacity = '1';
            if (_previewTransitionTimer) clearTimeout(_previewTransitionTimer);
            _previewTransitionTimer = setTimeout(() => {
              container.style.transition = '';
              _previewTransitionTimer = null;
            }, 60);
          }
        });
      });
    } else {
      // Content unchanged — just restore scroll
      if (tab._scroll) {
        const sv = document.querySelector('.vditor-sv');
        if (sv) sv.scrollTop = tab._scroll.sv;
        const preview = document.querySelector('.vditor-preview');
        if (preview) preview.scrollTop = tab._scroll.preview || 0;
      }
      if (isOutlinePanelVisible()) {
        if (window.requestIdleCallback) {
          requestIdleCallback(() => { try { renderOutline(); } catch (e) {} }, { timeout: 500 });
        } else {
          setTimeout(() => { try { renderOutline(); } catch (e) {} }, 200);
        }
      }
    }
  } else {
    isSwitching = false;
  }
}

async function closeTab(id) {
  const tab = tabs.get(id);
  if (!tab) return;

  if (tab.modified) {
    const shouldDiscard = await customConfirm({
      title: '关闭未保存的标签？',
      message: `<strong>${escapeHtml(tab.title)}</strong> 有未保存的修改，关闭后将丢失。`,
      confirmText: '丢弃修改',
      cancelText: '取消',
      confirmStyle: 'danger',
      icon: 'warning',
    });
    if (!shouldDiscard) return;
  }
  
  // Clean up filePathIndex
  if (tab.filePath) {
    filePathIndex.delete(tab.filePath);
  }
  
  tabs.delete(id);
  
  if (tabs.size === 0) {
    // Create a new untitled tab
    const newId = `untitled-${Date.now()}`;
    createTab(newId, '未命名', '');
    return;
  }
  
  if (activeTabId === id) {
    const nextId = tabs.keys().next().value;
    activeTabId = null; // Reset to force switch
    switchTab(nextId);
  } else {
    renderTabs();
  }
}

function createNewFile() {
  const id = `untitled-${Date.now()}`;
  createTab(id, '未命名', '');
}

// --- File Operations ---

const filePathIndex = new Map(); // Cache for faster lookup
const LARGE_FILE_THRESHOLD = () => (CONFIG.largeFileThreshold || 50) * 1000; // chars

async function handleFileOpen(content, filePath) {
  // Check if file is already open
  if (filePathIndex.has(filePath)) {
    const tabId = filePathIndex.get(filePath);
    if (tabs.has(tabId)) {
      const tab = tabs.get(tabId);
      tab.content = content;
      tab.modified = false;
      switchTab(tabId);
      return;
    }
  }
  
  for (const [tabId, tab] of tabs) {
    if (tab.filePath === filePath) {
      tab.content = content;
      tab.modified = false;
      switchTab(tabId);
      return;
    }
  }
  
  // Large file: lazy load in chunks to keep UI responsive
  if (content && content.length > LARGE_FILE_THRESHOLD()) {
    const id = filePath;
    const title = path.basename(filePath);
    const tab = { title, content: '', filePath: id, modified: false, _loading: true };
    const isUntitled = id.startsWith('untitled');
    tabs.set(id, tab);
    if (!isUntitled) filePathIndex.set(id, id);
    renderTabs();
    switchTab(id);
    flashStatus('正在加载大文件...');
    // Feed content in chunks via rAF to not block the UI
    const chunkSize = Math.ceil(content.length / 5);
    let loaded = 0;
    const feedNext = () => {
      const end = Math.min(loaded + chunkSize, content.length);
      tab.content += content.slice(loaded, end);
      loaded = end;
      if (vditor && activeTabId === id) {
        vditor.setValue(tab.content);
      }
      if (loaded < content.length) {
        requestAnimationFrame(feedNext);
      } else {
        tab._loading = false;
        tab.content = content;
        flashStatus('大文件加载完成');
      }
    };
    requestAnimationFrame(feedNext);
    return;
  }
  
  createTab(filePath, path.basename(filePath), content);
  addRecentFile(filePath);
}

function saveVaultPath(path) {
  try { localStorage.setItem('vditor-vault', path); } catch (e) {}
}

function loadSavedVaultPath() {
  try { return localStorage.getItem('vditor-vault'); } catch (e) { return null; }
}

// --- Folder Operations ---

let _loadingFolder = false;
let _watchTimer = null;
let _watchFileSnapshot = '';

function startWatchingVault() {
  stopWatchingVault();
  _watchTimer = setInterval(async () => {
    if (!currentFolder) return;
    try {
      // Watch root
      const items = await window.api.invoke('read-directory', currentFolder);
      const snapshot = JSON.stringify(items.map(i => i.path + '|' + (i.isDirectory ? 'd' : 'f')).sort());
      let changed = false;
      if (snapshot !== _watchFileSnapshot) {
        _watchFileSnapshot = snapshot;
        changed = true;
      }
      // Watch expanded subdirectories
      const tree = document.getElementById('fileTree');
      const expandedArrows = tree.querySelectorAll('.tree-arrow.expanded');
      for (const arrow of expandedArrows) {
        const dirPath = arrow.dataset.path;
        const treeItem = arrow.closest('.tree-item');
        if (!treeItem) continue;
        const childrenContainer = treeItem.nextElementSibling;
        if (!childrenContainer || !childrenContainer.classList.contains('tree-children')) continue;
        const subItems = await window.api.invoke('read-directory', dirPath);
        const subSnapshot = JSON.stringify(subItems.map(i => i.path + '|' + (i.isDirectory ? 'd' : 'f')).sort());
        const oldSnapshot = childrenContainer._watchSnapshot || '';
        if (subSnapshot !== oldSnapshot) {
          childrenContainer._watchSnapshot = subSnapshot;
          subItems.forEach(si => {
            if (!si.isDirectory && si.path.match(/\.(md|markdown)$/i)) {
              if (!allFiles.includes(si.path)) allFiles.push(si.path);
            }
          });
          let level = 0;
          let parent = childrenContainer.parentElement;
          while (parent && parent.id !== 'fileTree') {
            if (parent.classList.contains('tree-children')) level++;
            parent = parent.parentElement;
          }
          renderFileTree(subItems, dirPath, childrenContainer, level);
        }
      }
      if (changed) await refreshFileTree();
    } catch (e) {}
  }, (CONFIG.pollInterval || 3) * 1000);
}

function stopWatchingVault() {
  if (_watchTimer) { clearInterval(_watchTimer); _watchTimer = null; }
}

async function loadFolder(folderPath) {
  if (_loadingFolder) return;

  _loadingFolder = true;
  currentFolder = folderPath;
  vaultPath = folderPath;
  saveVaultPath(folderPath);
  window.api.invoke('set-vault', folderPath).catch(() => {});
  
  // Update vault path display
  const vaultEl = document.querySelector('.vault-text');
  if (vaultEl) vaultEl.textContent = path.basename(folderPath);
  document.getElementById('vaultPath').title = folderPath;

  updateTitle({ title: path.basename(folderPath) });
  await refreshFileTree();
  startWatchingVault();
  _loadingFolder = false;
}

let _refreshingTree = false;
let _pendingTreeRefresh = false;

async function refreshFileTree() {
  if (!currentFolder) return;
  if (_refreshingTree) {
    _pendingTreeRefresh = true;
    return;
  }
  _refreshingTree = true;
  try {
    const tree = document.getElementById('fileTree');
    const refreshBtn = document.querySelector('.vault-refresh');

    // Add spinning animation to button
    if (refreshBtn) {
      refreshBtn.classList.remove('spinning');
      // Reflow to restart the CSS animation on rapid re-clicks
      void refreshBtn.offsetWidth;
      refreshBtn.classList.add('spinning');
      setTimeout(() => refreshBtn.classList.remove('spinning'), 650);
    }

    // Add fade animation to tree
    tree.style.opacity = '0.5';
    tree.style.transition = 'opacity 0.15s';

    const items = await window.api.invoke('read-directory', currentFolder);
    const allMd = await collectAllMdFiles(currentFolder);
    allFiles = allMd;
    renderFileTree(items, currentFolder, tree);
    await loadExpandedChildren(tree);

    // Root-level drop target for moving files back to vault root
    if (!tree._dropReady) {
      tree._dropReady = true;
      tree.addEventListener('dragover', (e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; tree.classList.add('drop-target'); });
      tree.addEventListener('dragleave', () => tree.classList.remove('drop-target'));
      tree.addEventListener('drop', (e) => {
        e.preventDefault();
        tree.classList.remove('drop-target');
        const srcPath = e.dataTransfer.getData('text/plain');
        if (!srcPath) return;
        const filename = path.basename(srcPath);
        const destPath = path.join(currentFolder, filename);
        if (srcPath === destPath) return;
        moveFileNode(srcPath, destPath);
      });
      // Right-click on blank tree area: show "new file/folder here" menu
      tree.addEventListener('contextmenu', (e) => {
        if (e.target.closest('.tree-item')) return; // tree item handles its own
        e.preventDefault();
        e.stopPropagation();
        showTreeBlankContextMenu(e.clientX, e.clientY);
      });
    }

    // Restore opacity with animation
    requestAnimationFrame(() => {
      tree.style.opacity = '1';
    });
  } finally {
    _refreshingTree = false;
    if (_pendingTreeRefresh) {
      _pendingTreeRefresh = false;
      // Defer to next tick to avoid deep recursion
      setTimeout(() => refreshFileTree(), 0);
    }
  }
}

function collectMdFiles(items, result) {
  items.forEach(item => {
    if (item.isDirectory) {
      // Will be collected when expanded
    } else if (item.path.match(/\.(md|markdown)$/i)) {
      result.push(item.path);
    }
  });
}

// --- File Tree Icons (feather-style SVG, currentColor) ---

const FILE_ICONS = {
  folder: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>`,
  folderOpen: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 14l1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 2 2.04L20.42 18A2 2 0 0 1 18.66 20H3.34A2 2 0 0 1 1.39 18.36L2 8a2 2 0 0 1 2-2h4l2 3h6"/></svg>`,
  markdown: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><path d="M7 15v-3l1.5 2L10 12v3" stroke-width="1.5"/><path d="M13 12v3" stroke-width="1.5"/><path d="M13 15l1.5-1.5L13 12" stroke-width="1.5"/></svg>`,
  text: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="13" y2="17"/></svg>`,
  pdf: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><text x="12" y="18" text-anchor="middle" font-size="6" stroke="none" fill="currentColor" font-family="sans-serif" font-weight="700" stroke-width="0">PDF</text></svg>`,
  image: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>`,
  generic: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>`,
  chevron: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 6 15 12 9 18"/></svg>`,
};

function getFileIconKey(name) {
  const ext = name.split('.').pop()?.toLowerCase() || '';
  if (ext === 'md' || ext === 'markdown') return 'markdown';
  if (ext === 'txt') return 'text';
  if (ext === 'pdf') return 'pdf';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg'].includes(ext)) return 'image';
  return 'generic';
}

async function collectAllMdFiles(dirPath) {
  const items = await window.api.invoke('read-directory', dirPath);
  const files = [];
  for (const item of items) {
    if (item.isDirectory) {
      const subFiles = await collectAllMdFiles(item.path);
      files.push(...subFiles);
    } else if (item.path.match(/\.(md|markdown)$/i)) {
      files.push(item.path);
    }
  }
  return files;
}

// Helper: create a single tree item DOM element
function createTreeItemElement(item) {
  const el = document.createElement('div');
  if (item.isDirectory) {
    el.className = 'tree-item';
    el.innerHTML = `<span class="tree-arrow" data-path="${item.path}">${FILE_ICONS.chevron}</span><span class="tree-icon folder">${FILE_ICONS.folder}</span><span class="tree-name">${item.name}</span>`;
    el.draggable = false;
    el.addEventListener('dragover', (e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; el.classList.add('drop-target'); });
    el.addEventListener('dragleave', () => el.classList.remove('drop-target'));
    el.addEventListener('drop', (e) => {
      e.preventDefault();
      el.classList.remove('drop-target');
      const srcPath = e.dataTransfer.getData('text/plain');
      if (!srcPath) return;
      const filename = path.basename(srcPath);
      const destPath = path.join(item.path, filename);
      if (srcPath === destPath) return;
      moveFileNode(srcPath, destPath);
    });
    el.addEventListener('click', (e) => {
      if (e.target.closest('.tree-arrow')) return;
      const arrow = el.querySelector('.tree-arrow');
      if (arrow) arrow.click();
    });
  } else {
    el.className = 'tree-item';
    const iconKey = getFileIconKey(item.name);
    el.innerHTML = `<span class="tree-arrow placeholder">${FILE_ICONS.chevron}</span><span class="tree-icon kind-${iconKey}">${FILE_ICONS[iconKey]}</span><span class="tree-name">${item.name}</span>`;
    el.draggable = true;
    el.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('text/plain', item.path);
      e.dataTransfer.setData('text/x-vditor-note', '1');
      e.dataTransfer.effectAllowed = 'move';
    });
    el.addEventListener('click', async () => {
      if (item.path.match(/\.(md|txt|markdown)$/i)) {
        const content = await window.api.invoke('read-file', item.path);
        if (content !== null) handleFileOpen(content, item.path);
      } else if (item.path.match(/\.pdf$/i)) {
        await window.api.invoke('open-pdf', item.path);
      }
    });
  }
  el.dataset.path = item.path;
  el.dataset.name = item.name;
  el.dataset.isDir = item.isDirectory ? '1' : '0';
  el.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    showFileContextMenu(e.clientX, e.clientY, item.path, item.isDirectory, el);
  });
  return el;
}

function renderFileTree(items, dirPath, container, level = 0) {
  const sorted = items.slice().sort((a, b) => {
    if (a.isDirectory && !b.isDirectory) return -1;
    if (!a.isDirectory && b.isDirectory) return 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });

  // Remember which directories are expanded (by path)
  const expandedPaths = new Set();
  const oldChildren = container.querySelectorAll('.tree-item');
  for (const el of oldChildren) {
    if (el.dataset.isDir === '1') {
      const arrow = el.querySelector('.tree-arrow');
      if (arrow && arrow.classList.contains('expanded')) {
        expandedPaths.add(el.dataset.path);
      }
    }
  }

  // Full rebuild: simpler, safer, and avoids subtle incremental DOM bugs
  container.innerHTML = '';

  for (const item of sorted) {
    const el = createTreeItemElement(item);
    container.appendChild(el);

    if (item.isDirectory) {
      const childrenContainer = document.createElement('div');
      childrenContainer.className = 'tree-children collapsed';
      childrenContainer.dataset.path = item.path;

      const arrow = el.querySelector('.tree-arrow');
      arrow.addEventListener('click', async (e) => {
        e.stopPropagation();
        const isExpanded = arrow.classList.contains('expanded');
        if (isExpanded) {
          arrow.classList.remove('expanded');
          childrenContainer.classList.add('collapsed');
        } else {
          arrow.classList.add('expanded');
          childrenContainer.classList.remove('collapsed');
          if (childrenContainer.children.length === 0) {
            const subItems = await window.api.invoke('read-directory', item.path);
            subItems.forEach(si => {
              if (!si.isDirectory && si.path.match(/\.(md|markdown)$/i)) {
                if (!allFiles.includes(si.path)) allFiles.push(si.path);
              }
            });
            renderFileTree(subItems, item.path, childrenContainer, level + 1);
            childrenContainer._watchSnapshot = JSON.stringify(subItems.map(i => i.path + '|' + (i.isDirectory ? 'd' : 'f')).sort());
          }
        }
      });

      // Restore expanded state if this directory was previously expanded
      if (expandedPaths.has(item.path)) {
        arrow.classList.add('expanded');
        childrenContainer.classList.remove('collapsed');
      }

      container.appendChild(childrenContainer);
    }
  }
}

// Load children for expanded directories after renderFileTree completes
async function loadExpandedChildren(container) {
  const expandedArrows = container.querySelectorAll('.tree-arrow.expanded');
  for (const arrow of expandedArrows) {
    const dirPath = arrow.dataset.path;
    const treeItem = arrow.closest('.tree-item');
    if (!treeItem) continue;
    const childrenContainer = treeItem.nextElementSibling;
    if (!childrenContainer || !childrenContainer.classList.contains('tree-children')) continue;
    if (childrenContainer.children.length > 0) continue;
    const subItems = await window.api.invoke('read-directory', dirPath);
    subItems.forEach(si => {
      if (!si.isDirectory && si.path.match(/\.(md|markdown)$/i)) {
        if (!allFiles.includes(si.path)) allFiles.push(si.path);
      }
    });
    renderFileTree(subItems, dirPath, childrenContainer);
    childrenContainer._watchSnapshot = JSON.stringify(subItems.map(i => i.path + '|' + (i.isDirectory ? 'd' : 'f')).sort());
  }
}

// Refresh children of a subdirectory if it is currently expanded in the tree
async function refreshSubdirectory(dirPath) {
  if (!currentFolder) return;
  const tree = document.getElementById('fileTree');
  const arrow = tree.querySelector(`.tree-arrow.expanded[data-path="${CSS.escape(dirPath)}"]`);
  if (!arrow) return;
  const treeItem = arrow.closest('.tree-item');
  if (!treeItem) return;
  const childrenContainer = treeItem.nextElementSibling;
  if (!childrenContainer || !childrenContainer.classList.contains('tree-children')) return;
  const subItems = await window.api.invoke('read-directory', dirPath);
  subItems.forEach(si => {
    if (!si.isDirectory && si.path.match(/\.(md|markdown)$/i)) {
      if (!allFiles.includes(si.path)) allFiles.push(si.path);
    }
  });
  // Compute nesting level from container depth
  let level = 0;
  let parent = childrenContainer.parentElement;
  while (parent && parent.id !== 'fileTree') {
    if (parent.classList.contains('tree-children')) level++;
    parent = parent.parentElement;
  }
  renderFileTree(subItems, dirPath, childrenContainer, level);
}

function initFileTreeKeyboard() {
  const tree = document.getElementById('fileTree');
  if (!tree) return;

  function getVisibleTreeItems() {
    return Array.from(tree.querySelectorAll('.tree-item')).filter(el => {
      // Skip items inside collapsed directories
      let parent = el.parentElement;
      while (parent && parent !== tree) {
        if (parent.classList.contains('tree-children') && parent.classList.contains('collapsed')) return false;
        parent = parent.parentElement;
      }
      return true;
    });
  }

  function getSelectedItem() {
    return tree.querySelector('.tree-item[data-selected="1"]');
  }

  function selectItem(el) {
    tree.querySelectorAll('.tree-item[data-selected="1"]').forEach(item => {
      item.removeAttribute('data-selected');
      item.classList.remove('active');
    });
    if (el) {
      el.setAttribute('data-selected', '1');
      el.classList.add('active');
      el.scrollIntoView({ block: 'nearest' });
    }
  }

  tree.addEventListener('keydown', (e) => {
    const items = getVisibleTreeItems();
    const selected = getSelectedItem();
    let idx = selected ? items.indexOf(selected) : -1;

    switch (e.key) {
      case 'ArrowDown': {
        e.preventDefault();
        const next = items[Math.min(idx + 1, items.length - 1)];
        if (next) selectItem(next);
        break;
      }
      case 'ArrowUp': {
        e.preventDefault();
        const prev = items[Math.max(idx - 1, 0)];
        if (prev) selectItem(prev);
        break;
      }
      case 'ArrowRight': {
        e.preventDefault();
        if (selected && selected.dataset.isDir === '1') {
          const arrow = selected.querySelector('.tree-arrow');
          if (arrow && !arrow.classList.contains('expanded')) {
            arrow.click();
          }
        }
        break;
      }
      case 'ArrowLeft': {
        e.preventDefault();
        if (selected && selected.dataset.isDir === '1') {
          const arrow = selected.querySelector('.tree-arrow');
          if (arrow && arrow.classList.contains('expanded')) {
            arrow.click();
          }
        }
        break;
      }
      case 'Enter': {
        e.preventDefault();
        if (selected) {
          if (selected.dataset.isDir === '1') {
            const arrow = selected.querySelector('.tree-arrow');
            if (arrow) arrow.click();
          } else {
            selected.click();
          }
        }
        break;
      }
      case 'F2': {
        e.preventDefault();
        if (selected) {
          const path = selected.dataset.path;
          const isDir = selected.dataset.isDir === '1';
          startInlineRename(selected, path, isDir);
        }
        break;
      }
      case 'Delete': {
        e.preventDefault();
        if (selected) {
          const p = selected.dataset.path;
          const isDir = selected.dataset.isDir === '1';
          deleteFileOrFolder(p, isDir);
        }
        break;
      }
    }
  });

  // Make tree focusable and select first item on focus
  tree.setAttribute('tabindex', '0');
  tree.addEventListener('focus', () => {
    if (!getSelectedItem()) {
      const first = getVisibleTreeItems()[0];
      if (first) selectItem(first);
    }
  });

  // Click selects item (in addition to opening)
  tree.addEventListener('click', (e) => {
    const item = e.target.closest('.tree-item');
    if (item) selectItem(item);
  });
}

async function moveFileNode(srcPath, destPath) {
  const result = await window.api.invoke('move-file', srcPath, destPath);
  if (result.success) {
    flashStatus('文件已移动');
    // Update open tab path if the moved file is open
    for (const [id, tab] of tabs) {
      if (tab.filePath === srcPath) {
        tab.filePath = destPath;
        tab.title = path.basename(destPath);
        renderTabs();
        break;
      }
    }
    // Refresh tree
    await refreshFileTree();
  } else {
    flashStatus('移动失败: ' + (result.error || ''));
  }
}

// --- File Tree Context Menu ---

let _activeContextMenu = null;

function closeContextMenu() {
  if (_activeContextMenu) {
    _activeContextMenu.classList.remove('open');
    const menu = _activeContextMenu;
    setTimeout(() => { if (menu.parentNode) menu.remove(); }, 150);
    _activeContextMenu = null;
  }
}

function buildContextMenu(items, x, y) {
  closeContextMenu();
  const menu = document.createElement('div');
  menu.className = 'context-menu';
  for (const it of items) {
    if (it.divider) {
      const div = document.createElement('div');
      div.className = 'context-menu-divider';
      menu.appendChild(div);
      continue;
    }
    const item = document.createElement('div');
    item.className = 'context-menu-item' + (it.danger ? ' danger' : '');
    item.innerHTML = `<span>${it.label}</span>${it.shortcut ? `<span class="shortcut">${it.shortcut}</span>` : ''}`;
    item.addEventListener('click', () => {
      closeContextMenu();
      try { it.action(); } catch (err) { console.error(err); }
    });
    menu.appendChild(item);
  }
  // First mount off-screen to measure size
  menu.style.left = '-9999px';
  menu.style.top = '-9999px';
  document.body.appendChild(menu);
  requestAnimationFrame(() => {
    const rect = menu.getBoundingClientRect();
    const vw = window.innerWidth, vh = window.innerHeight;
    const left = Math.min(x, vw - rect.width - 8);
    const top = Math.min(y, vh - rect.height - 8);
    menu.style.left = `${Math.max(8, left)}px`;
    menu.style.top = `${Math.max(8, top)}px`;
    menu.classList.add('open');
  });
  _activeContextMenu = menu;
  return menu;
}

function showFileContextMenu(x, y, targetPath, isDir, el) {
  const items = [];
  if (isDir) {
    items.push({ label: '新建笔记', action: () => createNoteIn(targetPath) });
    items.push({ label: '新建文件夹', action: () => createFolderIn(targetPath) });
    items.push({ divider: true });
  }
  items.push({ label: '重命名', shortcut: 'F2', action: () => startInlineRename(el, targetPath, isDir) });
  items.push({ label: '在资源管理器中显示', action: () => window.api.invoke('reveal-in-folder', targetPath) });
  if (!isDir && /\.(md|markdown|txt)$/i.test(targetPath)) {
    items.push({ label: '复制路径', action: () => {
      navigator.clipboard.writeText(targetPath);
      flashStatus('路径已复制');
    }});
  }
  items.push({ divider: true });
  items.push({ label: '移到回收站', danger: true, action: () => deleteFileOrFolder(targetPath, isDir) });
  buildContextMenu(items, x, y);
}

function showTreeBlankContextMenu(x, y) {
  if (!currentFolder) return;
  const items = [
    { label: '新建笔记', action: () => createNoteIn(currentFolder) },
    { label: '新建文件夹', action: () => createFolderIn(currentFolder) },
    { divider: true },
    { label: '在资源管理器中显示', action: () => window.api.invoke('reveal-in-folder', currentFolder) },
    { label: '刷新', action: () => refreshFileTree() },
  ];
  buildContextMenu(items, x, y);
}

async function createNoteIn(dirPath) {
  const result = await window.api.invoke('create-file', dirPath, '未命名笔记.md');
  if (result.success) {
    invalidateSearchIndex();
    await refreshFileTree();
    const content = await window.api.invoke('read-file', result.path);
    if (content !== null) handleFileOpen(content, result.path);
    flashStatus('已新建笔记');
  } else {
    flashStatus('新建失败: ' + result.error);
  }
}

async function createFolderIn(dirPath) {
  const result = await window.api.invoke('create-folder', dirPath, '新建文件夹');
  if (result.success) {
    invalidateSearchIndex();
    await refreshFileTree();
    flashStatus('已新建文件夹');
  } else {
    flashStatus('新建失败: ' + result.error);
  }
}

let _activeRename = null; // { input, commit, cancel } — prevent concurrent renames

function startInlineRename(el, targetPath, isDir) {
  if (!el) return;
  // Commit any already-active rename first
  if (_activeRename) _activeRename.commit();

  const nameEl = el.querySelector('.tree-name');
  if (!nameEl) return;
  const oldName = nameEl.textContent;
  const baseName = isDir ? oldName : oldName.replace(/\.[^.]+$/, '');
  const ext = isDir ? '' : (oldName.match(/\.[^.]+$/)?.[0] || '');

  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'tree-rename-input';
  input.value = baseName;
  input.addEventListener('click', (e) => e.stopPropagation());
  input.addEventListener('mousedown', (e) => e.stopPropagation());
  input.addEventListener('dblclick', (e) => e.stopPropagation());
  input.addEventListener('contextmenu', (e) => e.stopPropagation());
  nameEl.replaceWith(input);
  setTimeout(() => {
    input.focus();
    input.setSelectionRange(0, baseName.length);
  }, 0);

  let finished = false;
  const cleanup = () => {
    if (_activeRename && _activeRename.input === input) _activeRename = null;
  };

  const restore = () => {
    if (input.parentNode) {
      const span = document.createElement('span');
      span.className = 'tree-name';
      span.textContent = oldName;
      input.replaceWith(span);
    }
  };

  const commit = async () => {
    if (finished) return;
    finished = true;
    cleanup();
    const newBase = input.value.trim();
    if (!newBase || newBase === baseName) { restore(); return; }
    const newName = isDir ? newBase : `${newBase}${ext}`;
    const result = await window.api.invoke('rename-file', targetPath, newName);
    if (result.success) {
      for (const [id, tab] of tabs) {
        if (tab.filePath === targetPath) {
          tab.filePath = result.path;
          tab.title = path.basename(result.path);
          filePathIndex.delete(targetPath);
          filePathIndex.set(result.path, id);
          renderTabs();
          updateTitle(tab);
          break;
        }
      }
      flashStatus('已重命名');
      invalidateSearchIndex();
      await refreshFileTree();
    } else {
      flashStatus('重命名失败: ' + result.error);
      restore();
    }
  };

  const cancel = () => {
    if (finished) return;
    finished = true;
    cleanup();
    restore();
  };

  _activeRename = { input, commit, cancel };

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); commit(); }
    else if (e.key === 'Escape') { e.preventDefault(); cancel(); }
  });
  input.addEventListener('blur', () => {
    // Small delay so clicks on tree items don't steal DOM before commit
    setTimeout(() => { if (!finished) commit(); }, 100);
  });
}

// Cancel rename on outside click (global listener)
document.addEventListener('mousedown', (e) => {
  if (_activeRename && !_activeRename.input.contains(e.target)) {
    _activeRename.commit();
  }
}, true);

// Block tree-item interactions while renaming
document.addEventListener('click', (e) => {
  if (!_activeRename) return;
  const item = e.target.closest('.tree-item');
  if (item && !item.contains(_activeRename.input)) {
    e.stopPropagation();
    e.preventDefault();
    _activeRename.commit();
  }
}, true);

async function deleteFileOrFolder(targetPath, isDir) {
  const name = path.basename(targetPath);
  const kind = isDir ? '文件夹' : '文件';
  const ok = await customConfirm({
    title: `移到回收站？`,
    message: `${kind} <strong>${escapeHtml(name)}</strong> 将被移到系统回收站，可在那里恢复。`,
    confirmText: '移到回收站',
    cancelText: '取消',
    confirmStyle: 'danger',
    icon: 'danger',
  });
  if (!ok) return;
  const result = await window.api.invoke('delete-file', targetPath);
  if (result.success) {
    // Close any open tabs of deleted files (file or descendants)
    for (const [id, tab] of [...tabs]) {
      if (tab.filePath && (tab.filePath === targetPath || tab.filePath.startsWith(targetPath + path.sep))) {
        // Mark unmodified to skip confirm
        tab.modified = false;
        closeTab(id);
      }
    }
    flashStatus(`已移到回收站`);
    invalidateSearchIndex();
    await refreshFileTree();
  } else {
    flashStatus('删除失败: ' + result.error);
  }
}

// Close menus on outside click / escape / scroll
document.addEventListener('click', (e) => {
  if (_activeContextMenu && !_activeContextMenu.contains(e.target)) closeContextMenu();
}, true);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeContextMenu();
});
window.addEventListener('blur', closeContextMenu);

// path.sep helper (preload exposes nodePath.sep)
if (!path.sep) path.sep = '\\';


// --- Custom Confirm Modal ---

const MODAL_ICONS = {
  warning: `<svg viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>`,
  info: `<svg viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>`,
  question: `<svg viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>`,
  danger: `<svg viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-2 14a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>`,
};

/**
 * Promise-based custom confirm dialog.
 * @param {object} opts
 * @param {string} opts.title
 * @param {string} [opts.message]
 * @param {string} [opts.confirmText] default '确定'
 * @param {string} [opts.cancelText] default '取消'
 * @param {'danger'|'primary'} [opts.confirmStyle] default 'primary'
 * @param {'warning'|'info'|'question'|'danger'} [opts.icon]
 * @returns {Promise<boolean>}
 */
function customConfirm(opts = {}) {
  return new Promise((resolve) => {
    const {
      title = '确认操作',
      message = '',
      confirmText = '确定',
      cancelText = '取消',
      confirmStyle = 'primary',
      icon = confirmStyle === 'danger' ? 'danger' : 'question',
    } = opts;

    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.innerHTML = `
      <div class="modal ${confirmStyle === 'danger' ? 'danger' : ''}" role="dialog" aria-modal="true">
        <div class="modal-icon">${MODAL_ICONS[icon] || MODAL_ICONS.question}</div>
        <div class="modal-title">${escapeHtml(title)}</div>
        ${message ? `<div class="modal-message">${message}</div>` : ''}
        <div class="modal-actions">
          <button class="modal-btn" data-action="cancel">${escapeHtml(cancelText)}</button>
          <button class="modal-btn ${confirmStyle}" data-action="confirm">${escapeHtml(confirmText)}</button>
        </div>
      </div>
    `;
    document.body.appendChild(overlay);

    const close = (result) => {
      overlay.classList.remove('open');
      // Remove from DOM after exit animation
      setTimeout(() => { if (overlay.parentNode) overlay.remove(); }, 220);
      document.removeEventListener('keydown', onKey, true);
      resolve(result);
    };

    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(false); }
      else if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); close(true); }
    };

    overlay.addEventListener('click', (e) => {
      const action = e.target.closest('[data-action]')?.dataset.action;
      if (action === 'confirm') close(true);
      else if (action === 'cancel') close(false);
      else if (e.target === overlay) close(false);
    });

    document.addEventListener('keydown', onKey, true);

    // Show with animation on next frame, then auto-focus confirm
    requestAnimationFrame(() => {
      overlay.classList.add('open');
      const btn = overlay.querySelector(`[data-action="confirm"]`);
      if (btn) btn.focus();
    });
  });
}


// --- Palette: Command Palette + Quick Open + Global Search ---

let _paletteState = null; // { mode: 'command'|'file'|'search'|'heading', items, filtered, selectedIndex, overlay }
let _searchIndex = null;  // { files: [{ path, name, content }], builtAt }
const SEARCH_INDEX_TTL = () => (CONFIG.searchIndexTTL || 60) * 1000;
const MAX_RECENT_FILES = () => CONFIG.maxRecentFiles || 15;
let _recentFiles = []; // [{ path, name, openedAt }]

function loadRecentFiles() {
  try {
    const raw = localStorage.getItem('vditor-recent-files');
    if (raw) _recentFiles = JSON.parse(raw);
  } catch (e) { _recentFiles = []; }
}

function saveRecentFiles() {
  try {
    localStorage.setItem('vditor-recent-files', JSON.stringify(_recentFiles.slice(0, MAX_RECENT_FILES())));
  } catch (e) {}
}

function addRecentFile(filePath) {
  if (!filePath || filePath.startsWith('untitled')) return;
  _recentFiles = _recentFiles.filter(f => f.path !== filePath);
  _recentFiles.unshift({ path: filePath, name: path.basename(filePath), openedAt: Date.now() });
  if (_recentFiles.length > MAX_RECENT_FILES()) _recentFiles.length = MAX_RECENT_FILES();
  saveRecentFiles();
}

function getCommands() {
  return [
    { id: 'new-file', label: '新建笔记', group: '文件', icon: '＋', shortcut: 'Ctrl+N', action: () => createNewFile() },
    { id: 'open-file', label: '打开文件...', group: '文件', icon: '📂', shortcut: 'Ctrl+O', action: () => triggerOpenFile() },
    { id: 'open-folder', label: '打开文件夹...', group: '文件', icon: '📁', shortcut: 'Ctrl+Shift+O', action: () => triggerOpenFolder() },
    { id: 'import-word', label: '导入 Word 文档...', group: '文件', icon: '📄', action: () => triggerImportWord() },
    { id: 'quick-open', label: '快速打开文件', group: '文件', icon: '⚡', shortcut: 'Ctrl+P', action: () => openPalette('file') },
    { id: 'save', label: '保存', group: '文件', icon: '💾', shortcut: 'Ctrl+S', action: () => saveFile() },
    { id: 'save-as', label: '另存为...', group: '文件', icon: '💿', shortcut: 'Ctrl+Shift+S', action: () => saveFileAs() },
    { id: 'close-tab', label: '关闭当前标签', group: '文件', icon: '❌', shortcut: 'Ctrl+W', action: () => closeTab(activeTabId) },
    { id: 'goto-heading', label: '转到标题...', group: '导航', icon: '➡', shortcut: 'Ctrl+Shift+G', action: () => openPalette('heading') },
    { id: 'toggle-sidebar', label: '切换侧边栏', group: '视图', icon: '◧', shortcut: 'Ctrl+B', action: () => toggleSidebar() },
    { id: 'find', label: '查找', group: '编辑', icon: '🔍', shortcut: 'Ctrl+F', action: () => openFindBar(false) },
    { id: 'replace', label: '替换', group: '编辑', icon: '✎', shortcut: 'Ctrl+H', action: () => openFindBar(true) },
    { id: 'global-search', label: '全局搜索', group: '导航', icon: '🔎', shortcut: 'Ctrl+Shift+F', action: () => openPalette('search') },
    { id: 'export-pdf', label: '导出 PDF', group: '导出', icon: '📄', shortcut: 'Ctrl+Shift+P', action: () => exportPDF() },
    { id: 'export-word', label: '导出 Word', group: '导出', icon: '📝', shortcut: 'Ctrl+Shift+W', action: () => exportWord() },
    { id: 'clear-ai', label: '清空 AI 对话', group: 'AI', icon: '🗑', action: () => clearAIChat() },
    { id: 'theme-light', label: '主题: Light', group: '外观', icon: '☀', action: () => setTheme('light') },
    { id: 'theme-dark', label: '主题: Dark', group: '外观', icon: '🌙', action: () => setTheme('dark') },
    { id: 'theme-sepia', label: '主题: Sepia', group: '外观', icon: '📜', action: () => setTheme('sepia') },
    { id: 'theme-nord', label: '主题: Nord', group: '外观', icon: '❄', action: () => setTheme('nord') },
    { id: 'theme-rosepine', label: '主题: Rose Pine', group: '外观', icon: '🌸', action: () => setTheme('rosepine') },
    { id: 'select-vault', label: '选择笔记库位置...', group: '文件', icon: '🏠', action: () => selectVault() },
    { id: 'pick-bg-color', label: '编辑区背景颜色...', group: '外观', icon: '🎨', action: () => pickEditorBackgroundColor() },
    { id: 'pick-bg-image', label: '编辑区背景图片...', group: '外观', icon: '🖼', action: () => pickEditorBackgroundImage() },
    { id: 'clear-bg', label: '清除编辑区背景', group: '外观', icon: '🚫', action: () => clearEditorBackground() },
    { id: 'open-settings', label: '打开设置...', group: '外观', icon: '⚙', shortcut: 'Ctrl+,', action: () => openSettingsPanel() },
  ];
}

// Fuzzy match: returns score (higher = better) or -1 if not match.
function fuzzyScore(query, target) {
  if (!query) return 0;
  const q = query.toLowerCase();
  const t = target.toLowerCase();
  // Exact substring is best
  const idx = t.indexOf(q);
  if (idx !== -1) return 1000 - idx;
  // Subsequence match
  let qi = 0, score = 0, lastMatch = -1;
  for (let i = 0; i < t.length && qi < q.length; i++) {
    if (t[i] === q[qi]) {
      if (lastMatch === -1) score += 50;
      else score += Math.max(1, 10 - (i - lastMatch));
      lastMatch = i;
      qi++;
    }
  }
  return qi === q.length ? score : -1;
}

function highlightMatches(text, query) {
  if (!query) return escapeHtml(text);
  const lower = text.toLowerCase();
  const q = query.toLowerCase();
  let out = '';
  let i = 0;
  while (i < text.length) {
    const idx = lower.indexOf(q, i);
    if (idx === -1) { out += escapeHtml(text.slice(i)); break; }
    out += escapeHtml(text.slice(i, idx));
    out += '<mark>' + escapeHtml(text.slice(idx, idx + q.length)) + '</mark>';
    i = idx + q.length;
  }
  return out;
}

async function buildSearchIndex(force = false) {
  if (!force && _searchIndex && (Date.now() - _searchIndex.builtAt < SEARCH_INDEX_TTL())) {
    return _searchIndex;
  }
  if (!allFiles || !allFiles.length) {
    _searchIndex = { files: [], builtAt: Date.now() };
    return _searchIndex;
  }
  const mdFiles = allFiles.filter(f => /\.(md|markdown|txt)$/i.test(f));
  const results = await window.api.invoke('batch-read-files', mdFiles);
  const files = [];
  for (let i = 0; i < mdFiles.length; i++) {
    const r = results[i];
    if (r && typeof r.content === 'string') {
      files.push({ path: mdFiles[i], name: path.basename(mdFiles[i]), content: r.content });
    }
  }
  _searchIndex = { files, builtAt: Date.now() };
  return _searchIndex;
}

function openPalette(mode) {
  // If already open in same mode, just refocus
  if (_paletteState && _paletteState.mode === mode) {
    _paletteState.input.focus();
    _paletteState.input.select();
    return;
  }
  closePalette();
  const overlay = document.createElement('div');
  overlay.className = 'palette-overlay';
  const inputPlaceholder = {
    command: '输入命令...  (键入文件名直接打开)',
    file: '快速打开文件...',
    heading: '转到标题...',
    search: '搜索所有笔记内容...',
  }[mode] || '';
  const footerHint = mode === 'heading'
    ? '<span><kbd>↑</kbd><kbd>↓</kbd> 选择  <kbd>↵</kbd> 跳转  <kbd>Esc</kbd> 关闭</span>'
    : '<span><kbd>↑</kbd><kbd>↓</kbd> 选择  <kbd>Alt</kbd>+<kbd>1~9</kbd> 快捷打开  <kbd>↵</kbd> 确认  <kbd>Esc</kbd> 关闭</span>';
  overlay.innerHTML = `
    <div class="palette" role="dialog">
      <input class="palette-input" type="text" placeholder="${inputPlaceholder}" autofocus />
      <div class="palette-list" id="paletteList"></div>
      <div class="palette-footer">
        ${footerHint}
        <span id="paletteCount"></span>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);

  const input = overlay.querySelector('.palette-input');
  const list = overlay.querySelector('.palette-list');
  const counter = overlay.querySelector('#paletteCount');

  _paletteState = { mode, overlay, input, list, counter, items: [], selectedIndex: 0 };

  requestAnimationFrame(() => overlay.classList.add('open'));

  if (mode === 'search') {
    list.innerHTML = '<div class="palette-empty">建立索引中...</div>';
    counter.textContent = '';
    buildSearchIndex(false).then(() => {
      counter.textContent = `${_searchIndex.files.length} 个文件`;
      updatePaletteResults('');
    });
  } else {
    counter.textContent = '';
    updatePaletteResults('');
  }

  input.addEventListener('input', () => updatePaletteResults(input.value));
  input.addEventListener('keydown', handlePaletteKeydown);

  // Click outside closes
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closePalette();
  });
}

function closePalette() {
  if (!_paletteState) return;
  const { overlay } = _paletteState;
  overlay.classList.remove('open');
  setTimeout(() => { if (overlay.parentNode) overlay.remove(); }, 200);
  _paletteState = null;
}

function handlePaletteKeydown(e) {
  if (!_paletteState) return;
  const { items, selectedIndex } = _paletteState;
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closePalette(); return; }
  if (e.key === 'ArrowDown' || (e.key === 'n' && e.ctrlKey)) {
    e.preventDefault();
    if (!items.length) return;
    _paletteState.selectedIndex = Math.min(items.length - 1, selectedIndex + 1);
    renderPaletteSelection();
  } else if (e.key === 'ArrowUp' || (e.key === 'p' && e.ctrlKey)) {
    e.preventDefault();
    if (!items.length) return;
    _paletteState.selectedIndex = Math.max(0, selectedIndex - 1);
    renderPaletteSelection();
  } else if (e.key === 'Enter') {
    e.preventDefault();
    const item = items[selectedIndex];
    if (item) activatePaletteItem(item);
  } else if (e.altKey && /^Digit[1-9]$/.test(e.code)) {
    e.preventDefault();
    const idx = parseInt(e.code.replace('Digit', ''), 10) - 1;
    const item = items[idx];
    if (item) activatePaletteItem(item);
  }
}

function renderPaletteSelection() {
  if (!_paletteState) return;
  const { list, selectedIndex } = _paletteState;
  const children = list.querySelectorAll('.palette-item');
  children.forEach((el, i) => el.classList.toggle('selected', i === selectedIndex));
  const active = children[selectedIndex];
  if (active) {
    const rect = active.getBoundingClientRect();
    const listRect = list.getBoundingClientRect();
    if (rect.bottom > listRect.bottom) active.scrollIntoView({ block: 'end' });
    else if (rect.top < listRect.top) active.scrollIntoView({ block: 'start' });
  }
}

function updatePaletteResults(query) {
  if (!_paletteState) return;
  const { mode, list, counter } = _paletteState;
  let items = [];

  if (mode === 'command') {
    const q = query.trim();
    const cmds = getCommands();
    if (!q) {
      // Show recent files first, then all commands grouped
      const recent = _recentFiles
        .filter(r => allFiles.includes(r.path))
        .map(r => ({ type: 'file', label: r.name, sub: path.dirname(r.path), group: '最近打开', action: () => openFileByPath(r.path) }));
      const cmdItems = cmds.map(c => ({ type: 'command', label: c.label, shortcut: c.shortcut, group: c.group, icon: c.icon, action: c.action }));
      items = [...recent, ...cmdItems];
    } else {
      const fileMatches = (allFiles || [])
        .filter(f => /\.(md|markdown|txt)$/i.test(f))
        .map(f => ({ path: f, name: path.basename(f), score: fuzzyScore(q, path.basename(f)) }))
        .filter(x => x.score >= 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 20)
        .map(x => ({ type: 'file', label: x.name, sub: x.path, action: () => openFileByPath(x.path) }));
      const cmdMatches = cmds
        .map(c => ({ ...c, score: fuzzyScore(q, c.label) }))
        .filter(c => c.score >= 0)
        .sort((a, b) => b.score - a.score);
      items = [...fileMatches, ...cmdMatches.map(c => ({ type: 'command', label: c.label, shortcut: c.shortcut, group: c.group, icon: c.icon, action: c.action }))];
    }
  } else if (mode === 'file') {
    const q = query.trim();
    if (!q && _recentFiles.length) {
      // Show recent files first, then all files
      const recentPaths = new Set(_recentFiles.map(r => r.path));
      const recent = _recentFiles
        .filter(r => allFiles.includes(r.path))
        .map(r => ({ type: 'file', label: r.name, sub: path.dirname(r.path), group: '最近打开', action: () => openFileByPath(r.path) }));
      const others = (allFiles || [])
        .filter(f => /\.(md|markdown|txt)$/i.test(f) && !recentPaths.has(f))
        .map(f => ({ type: 'file', label: path.basename(f), sub: path.dirname(f), action: () => openFileByPath(f) }));
      items = [...recent, ...others];
    } else {
      items = (allFiles || [])
        .filter(f => /\.(md|markdown|txt)$/i.test(f))
        .map(f => ({ path: f, name: path.basename(f), score: fuzzyScore(q, path.basename(f)) }))
        .filter(x => x.score >= 0)
        .sort((a, b) => b.score - a.score)
        .map(x => ({ type: 'file', label: x.name, sub: x.path, action: () => openFileByPath(x.path) }));
    }
  } else if (mode === 'heading') {
    const q = query.trim();
    const contentEl = document.querySelector('.vditor-content');
    const headings = contentEl ? Array.from(contentEl.querySelectorAll('h1, h2, h3, h4, h5, h6')) : [];
    if (!headings.length) {
      list.innerHTML = '<div class="palette-empty">当前文件没有标题</div>';
      _paletteState.items = [];
      counter.textContent = '';
      return;
    }
    const headingItems = headings.map((h, i) => {
      const text = h.textContent.trim();
      const level = parseInt(h.tagName[1], 10);
      return { index: i, text, level, score: q ? fuzzyScore(q, text) : 0 };
    }).filter(h => !q || h.score >= 0).sort((a, b) => q ? b.score - a.score : a.index - b.index);
    items = headingItems.map(h => ({
      type: 'heading',
      label: h.text,
      sub: 'H' + h.level,
      level: h.level,
      action: () => gotoHeadingIndex(h.index),
    }));
  } else if (mode === 'search') {
    const q = query.trim();
    if (!_searchIndex) {
      list.innerHTML = '<div class="palette-empty">索引未就绪</div>';
      _paletteState.items = [];
      counter.textContent = '';
      return;
    }
    if (!q) {
      // Show recently modified files (top 30 by path order)
      items = _searchIndex.files.slice(0, 30).map(f => ({
        type: 'file', label: f.name, sub: f.path,
        action: () => openFileByPath(f.path)
      }));
    } else {
      const ql = q.toLowerCase();
      const matches = [];
      for (const f of _searchIndex.files) {
        const lower = f.content.toLowerCase();
        let idx = lower.indexOf(ql);
        if (idx === -1) {
          // also match filename
          if (f.name.toLowerCase().includes(ql)) {
            matches.push({ path: f.path, name: f.name, snippet: f.content.slice(0, 80), idx: -1 });
          }
          continue;
        }
        const start = Math.max(0, idx - 30);
        const end = Math.min(f.content.length, idx + ql.length + 40);
        let snippet = f.content.slice(start, end).replace(/\s+/g, ' ').trim();
        if (start > 0) snippet = '…' + snippet;
        if (end < f.content.length) snippet = snippet + '…';
        matches.push({ path: f.path, name: f.name, snippet, idx });
      }
      // Sort: filename matches first, then by earliest match offset
      matches.sort((a, b) => {
        const aFn = a.name.toLowerCase().includes(ql) ? 0 : 1;
        const bFn = b.name.toLowerCase().includes(ql) ? 0 : 1;
        if (aFn !== bFn) return aFn - bFn;
        return (a.idx === -1 ? 1e9 : a.idx) - (b.idx === -1 ? 1e9 : b.idx);
      });
      items = matches.slice(0, 60).map(m => ({
        type: 'search', label: m.name, sub: m.snippet, path: m.path, query: q,
        action: () => openFileByPath(m.path, q),
      }));
      counter.textContent = `${matches.length} 个匹配`;
    }
  }

  _paletteState.items = items;
  _paletteState.selectedIndex = 0;
  renderPaletteList();
}

function renderPaletteList() {
  if (!_paletteState) return;
  const { mode, list, items } = _paletteState;
  if (!items.length) {
    list.innerHTML = '<div class="palette-empty">没有匹配的结果</div>';
    return;
  }
  const query = _paletteState.input.value.trim();

  // Build grouped items for command mode with empty query
  let displayItems = items;
  if (mode === 'command' && !query) {
    const groups = {};
    for (const it of items) {
      const g = it.group || '其他';
      if (!groups[g]) groups[g] = [];
      groups[g].push(it);
    }
    const groupOrder = ['最近打开', '文件', '导航', '编辑', '视图', '导出', 'AI', '外观', '其他'];
    displayItems = [];
    for (const g of groupOrder) {
      if (groups[g]) displayItems.push(...groups[g]);
    }
    // Append any remaining groups not in order
    for (const g of Object.keys(groups)) {
      if (!groupOrder.includes(g)) displayItems.push(...groups[g]);
    }
    // Update state so keyboard nav aligns
    _paletteState.items = displayItems;
  }

  let lastGroup = null;
  const html = displayItems.map((it, i) => {
    let groupHeader = '';
    if (mode === 'command' && !query && it.group && it.group !== lastGroup) {
      lastGroup = it.group;
      groupHeader = `<div class="palette-group">${escapeHtml(it.group)}</div>`;
    }
    let icon = it.icon || '⌘';
    if (it.type === 'file') icon = icon !== '⌘' ? icon : '📝';
    else if (it.type === 'search') icon = '🔍';
    else if (it.type === 'heading') icon = '#';
    const title = it.type === 'search' || it.type === 'file'
      ? highlightMatches(it.label, query)
      : escapeHtml(it.label);
    const sub = it.sub
      ? `<div class="${it.type === 'search' ? 'palette-snippet' : 'palette-path'}">${
          it.type === 'search' ? highlightMatches(it.sub, query) : escapeHtml(it.sub)
        }</div>`
      : '';
    const shortcut = it.shortcut
      ? `<div class="palette-hint">${escapeHtml(it.shortcut)}</div>`
      : '';
    const numberBadge = i < 9 ? `<div class="palette-number">${i + 1}</div>` : '';
    return `${groupHeader}<div class="palette-item${i === 0 ? ' selected' : ''}" data-index="${i}">
      <span class="palette-icon">${icon}</span>
      <div class="palette-text"><div class="palette-title">${title}</div>${sub}</div>
      ${shortcut}${numberBadge}
    </div>`;
  }).join('');
  list.innerHTML = html;
  list.querySelectorAll('.palette-item').forEach((el, i) => {
    el.addEventListener('click', () => activatePaletteItem(displayItems[i]));
    el.addEventListener('mouseenter', () => {
      _paletteState.selectedIndex = i;
      renderPaletteSelection();
    });
  });
}

function activatePaletteItem(item) {
  if (!item) return;
  closePalette();
  setTimeout(() => {
    try { item.action(); } catch (err) { console.error('Palette action failed:', err); }
  }, 50);
}

async function openFileByPath(filePath, highlightQuery) {
  const content = await window.api.invoke('read-file', filePath);
  if (content !== null) {
    handleFileOpen(content, filePath);
    if (highlightQuery) {
      // Schedule a find after content renders
      setTimeout(() => {
        const findInput = document.getElementById('findInput');
        if (findInput) {
          findInput.value = highlightQuery;
          openFindBar(false);
          findNext();
        }
      }, 400);
    }
  }
}

function gotoHeadingIndex(index) {
  const contentEl = document.querySelector('.vditor-content');
  if (!contentEl) return;
  const headings = Array.from(contentEl.querySelectorAll('h1, h2, h3, h4, h5, h6'));
  const heading = headings[index];
  if (!heading) return;
  heading.scrollIntoView({ behavior: 'smooth', block: 'start' });
  // Briefly highlight the heading
  const originalBg = heading.style.background;
  heading.style.background = 'rgba(255,209,64,0.25)';
  heading.style.transition = 'background 0.8s ease';
  setTimeout(() => { heading.style.background = originalBg; }, 1200);
}

// Invalidate search index when files change
function invalidateSearchIndex() {
  _searchIndex = null;
}


async function saveFile() {
  const tab = tabs.get(activeTabId);
  if (!tab || !vditor) {
    flashStatus('保存失败: 无活动标签');
    return;
  }

  const content = vditor.getValue();
  
  if (tab.filePath && !tab.filePath.startsWith('untitled')) {
    // Existing file - save directly
    const result = await window.api.invoke('save-current-file', tab.filePath, content);
    if (result) {
      tab.content = content;
      tab.modified = false;
      lastContent = content;
      const tabEl = document.querySelector(`.tab[data-id="${activeTabId}"]`);
      if (tabEl) tabEl.classList.remove('dirty');
      updateTitle(tab);
      invalidateSearchIndex();
      flashStatus('✓ 已保存');
    } else {
      flashStatus('✗ 保存失败');
    }
  } else {
    // New file - show save dialog
    const res = await window.api.invoke('save-file-dialog', content);
    if (res) {
      tab.filePath = res;
      tab.title = path.basename(res);
      tab.content = content;
      tab.modified = false;
      lastContent = content;
      filePathIndex.set(res, activeTabId);
      renderTabs();
      updateTitle(tab);
      invalidateSearchIndex();
      await refreshFileTree();
      flashStatus('✓ 已保存');
    }
  }
}

async function saveFileAs() {
  if (!vditor) return;
  const content = vditor.getValue();
  const res = await window.api.invoke('save-file-dialog', content);
  if (res) {
    const tab = tabs.get(activeTabId);
    if (!tab) return;

    tab.filePath = res;
    tab.title = path.basename(res);
    tab.content = content;
    tab.modified = false;
    lastContent = content;
    filePathIndex.set(res, activeTabId);
    renderTabs();
    updateTitle(tab);
    invalidateSearchIndex();
    await refreshFileTree();
    flashStatus('已另存为');
  }
}

// --- UI ---

function toggleSidebar() {
  const sidebar = document.getElementById('sidebar');
  const wasCollapsed = sidebar.classList.contains('collapsed');
  sidebar.classList.toggle('collapsed');
  if (wasCollapsed) {
    // Expanding: restore saved width (inline style overrides CSS class)
    const savedWidth = localStorage.getItem('sidebar-width');
    sidebar.style.width = savedWidth ? savedWidth + 'px' : '';
    const onEnd = () => {
      if (vditor) vditor.resize();
      sidebar.removeEventListener('transitionend', onEnd);
    };
    sidebar.addEventListener('transitionend', onEnd);
  } else {
    // Collapsing: clear inline width so CSS class width:0 takes effect
    sidebar.style.width = '';
    if (vditor) vditor.resize();
  }
}

function toggleSidebarMore() {
  // Sidebar more-menu removed.
}

// --- Editor Background (custom) ---

const EDITOR_BG_KEY = 'editor-bg';
const EDITOR_BG_VEIL_KEY = 'editor-bg-veil';

function loadEditorBackground() {
  try {
    const raw = localStorage.getItem(EDITOR_BG_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (e) {
    return null;
  }
}

function saveEditorBackground(bg) {
  try {
    if (!bg) localStorage.removeItem(EDITOR_BG_KEY);
    else localStorage.setItem(EDITOR_BG_KEY, JSON.stringify(bg));
  } catch (e) {}
  CONFIG.editorBgColor = bg?.color || null;
  CONFIG.editorBgImage = bg?.imagePath || null;
  saveSettings();
}

function applyEditorBackground(bg) {
  const container = document.querySelector('.editor-container');
  if (!container) return;

  // Keep veil applied even if background isn't currently set.
  applyEditorBackgroundStrength(loadEditorBackgroundStrength());

  if (!bg || (!bg.color && !bg.imagePath)) {
    container.classList.remove('custom-bg');
    container.style.removeProperty('--editor-bg-color');
    container.style.removeProperty('--editor-bg-image');
    return;
  }

  container.classList.add('custom-bg');

  if (bg.color) container.style.setProperty('--editor-bg-color', bg.color);
  else container.style.removeProperty('--editor-bg-color');

  if (bg.imagePath) {
    const url = `url("file:///${String(bg.imagePath).replace(/\\/g, '/')}")`;
    container.style.setProperty('--editor-bg-image', url);
  } else {
    container.style.removeProperty('--editor-bg-image');
  }
}

function loadEditorBackgroundStrength() {
  try {
    const raw = localStorage.getItem(EDITOR_BG_VEIL_KEY);
    const n = raw == null ? NaN : Number(raw);
    if (!Number.isFinite(n)) return 60;
    return Math.max(0, Math.min(100, Math.round(n)));
  } catch (e) {
    return 60;
  }
}

function applyEditorBackgroundStrength(percent) {
  const container = document.querySelector('.editor-container');
  if (!container) return;
  const p = Math.max(0, Math.min(100, Number(percent)));
  const alpha = p / 100;
  container.style.setProperty('--editor-bg-veil', String(alpha));

  const slider = document.getElementById('editorBgStrength');
  if (slider && String(slider.value) !== String(Math.round(p))) slider.value = String(Math.round(p));
  const label = document.getElementById('editorBgStrengthValue');
  if (label) label.textContent = `${Math.round(p)}%`;
}

function setEditorBackgroundStrength(percent) {
  const p = Math.max(0, Math.min(100, Number(percent)));
  try { localStorage.setItem(EDITOR_BG_VEIL_KEY, String(Math.round(p))); } catch (e) {}
  CONFIG.editorBgStrength = Math.round(p);
  saveSettings();
  applyEditorBackgroundStrength(p);
}

function pickEditorBackgroundColor() {
  const input = document.createElement('input');
  input.type = 'color';
  const existing = loadEditorBackground();
  input.value = (existing?.color && /^#[0-9a-fA-F]{6}$/.test(existing.color)) ? existing.color : '#ffffff';

  input.addEventListener('input', () => {
    const next = { ...(existing || {}), color: input.value };
    saveEditorBackground(next);
    applyEditorBackground(next);
  });
  input.addEventListener('change', () => {
    const next = { ...(loadEditorBackground() || {}), color: input.value };
    saveEditorBackground(next);
    applyEditorBackground(next);
  });
  input.click();
}

function pickEditorBackgroundImage() {
  const input = document.getElementById('bgImageInput');
  if (!input) return;
  input.onchange = () => {
    const file = input.files && input.files[0];
    if (file) {
      const existing = loadEditorBackground() || {};
      const next = { ...existing, imagePath: file.path };
      saveEditorBackground(next);
      applyEditorBackground(next);
    }
    input.value = '';
  };
  input.click();
}

function clearEditorBackground() {
  saveEditorBackground(null);
  applyEditorBackground(null);
}

function openFindBar(showReplace) {
  const bar = document.getElementById('findBar');
  bar.classList.add('visible');
  document.getElementById('replaceInput').style.display = showReplace ? 'block' : 'none';
  document.getElementById('replaceBtn').style.display = showReplace ? 'inline-block' : 'none';
  document.getElementById('replaceAllBtn').style.display = showReplace ? 'inline-block' : 'none';
  document.getElementById('findInput').focus();
}

function closeFindBar() {
  document.getElementById('findBar').classList.remove('visible');
}

function findPrev() {
  const q = document.getElementById('findInput').value;
  if (q) window.find(q, false, true);
}

function findNext() {
  const q = document.getElementById('findInput').value;
  if (q) window.find(q, false, false);
}

function doReplace() {
  const find = document.getElementById('findInput').value;
  const replace = document.getElementById('replaceInput').value;
  if (find && vditor) vditor.setValue(vditor.getValue().replace(find, replace.replace(/\$/g, '$$$$')));
}

function doReplaceAll() {
  const find = document.getElementById('findInput').value;
  const replace = document.getElementById('replaceInput').value;
  if (!find || !vditor) return;
  const content = vditor.getValue();
  if (find === replace) return;
  vditor.setValue(content.split(find).join(replace));
}

function execUndo() { document.execCommand('undo'); }
function execRedo() { document.execCommand('redo'); }

// --- Drag & Drop ---

function initDragDrop() {
  const overlay = document.getElementById('dragOverlay');

  const hideOverlay = () => overlay.classList.remove('visible');

  document.addEventListener('dragover', e => {
    // Skip internal tree drags
    if (e.dataTransfer?.types?.includes('text/x-vditor-note')) return;
    // Only intercept file drags, not text drags from other apps
    const types = e.dataTransfer?.types;
    if (!types?.includes('Files')) return;
    e.preventDefault(); overlay.classList.add('visible');
  });
  document.addEventListener('dragleave', e => { if (e.relatedTarget === null) hideOverlay(); });
  document.addEventListener('dragend', hideOverlay);
  document.addEventListener('drop', async e => {
    e.preventDefault();
    e.stopPropagation();
    hideOverlay();
    // Skip internal tree drags
    const types = e.dataTransfer && e.dataTransfer.types;
    if (types && types.indexOf && types.indexOf('text/x-vditor-note') >= 0) return;
    const files = e.dataTransfer && e.dataTransfer.files;
    if (!files || !files.length) return;
    const file = files[0];
    if (!file.path) return;
    const ext = path.extname(file.path).toLowerCase();
    if (ext === '.md' || ext === '.markdown' || ext === '.txt') {
      const content = await window.api.invoke('read-file', file.path);
      if (content !== null) handleFileOpen(content, file.path);
    } else if (ext === '.png' || ext === '.jpg' || ext === '.jpeg' || ext === '.gif' || ext === '.webp') {
      handleImageDrop(file);
    }
  });
}

async function handlePaste(e) {
  const items = e.clipboardData?.items;
  if (!items) return;

  // Check what's in the clipboard first
  let hasText = false;
  const imageItems = [];
  for (const item of items) {
    if (item.type.startsWith('image/')) {
      imageItems.push(item);
    } else if (item.type.startsWith('text/')) {
      hasText = true;
    }
  }

  // If there's text content, let Vditor's native paste handler process it —
  // it handles text/html, text/plain, RTF, and embedded images much better.
  if (hasText) return;

  // Only images in clipboard — handle them ourselves
  if (imageItems.length > 0) {
    e.preventDefault();
    e.stopPropagation();
    for (const item of imageItems) {
      const blob = item.getAsFile();
      if (!blob) continue;
      const ext = item.type.split('/')[1] || 'png';
      const reader = new FileReader();
      reader.onload = async () => {
        try {
          const base64 = reader.result.split(',')[1];
          const savedPath = await window.api.invoke('save-image', base64, `Image-${Date.now()}.${ext}`);
          if (savedPath) vditor.insertValue(`![Image](file:///${savedPath.replace(/\\/g, '/')})`);
        } catch (err) {
          console.error('Image paste failed:', err);
        }
      };
      reader.readAsDataURL(blob);
    }
  }
}

async function handleImageDrop(file) {
  const reader = new FileReader();
  reader.onload = async () => {
    try {
      const base64 = reader.result.split(',')[1];
      const savedPath = await window.api.invoke('save-image', base64, file.name);
      if (savedPath && vditor) vditor.insertValue(`![${file.name}](file:///${savedPath.replace(/\\/g, '/')})`);
    } catch (err) {
      console.error('Image drop failed:', err);
    }
  };
  reader.readAsDataURL(file);
}

// --- Sidebar Panels ---
// Global AI chat session (single conversation across notes)
let aiChatMessages = []; // {role, content}
let aiChatInFlight = false;
let aiChatAbort = null;

// Outline is now handled by Vditor's built-in outlineRender
// Only need state tracking for outline visibility
let _previewTransitionTimer = null;
let suppressOutlineHighlightUntil = 0;

function isOutlinePanelVisible() {
  const p = document.getElementById('outlinePanel');
  if (!p) return false;
  return !p.classList.contains('panel-hidden');
}

function switchSidebarPanel(panel) {
  document.querySelectorAll('.sidebar-tab').forEach(el => {
    el.classList.toggle('active', el.dataset.panel === panel);
  });
  const filesPanel = document.getElementById('filesPanel');
  const outlinePanel = document.getElementById('outlinePanel');
  const aiPanel = document.getElementById('aiPanel');

  const panels = [
    { id: 'files', el: filesPanel },
    { id: 'outline', el: outlinePanel },
    { id: 'ai', el: aiPanel }
  ];

  // Overlay model: all panels stay in layout; we only fade via class.
  for (const p of panels) {
    if (!p.el) continue;
    p.el.classList.toggle('panel-hidden', p.id !== panel);
  }

  // Run panel-specific render after the panel becomes visible.
  requestAnimationFrame(() => {
    if (panel === 'outline') renderOutline();
    if (panel === 'ai') initAIChatUI();
  });
}

function toggleAIKeyVisibility() {
  const input = document.getElementById('aiApiKey');
  const btn = document.getElementById('aiKeyToggle');
  if (!input) return;
  const isVisible = input.type === 'text';
  input.type = isVisible ? 'password' : 'text';
  if (btn) {
    btn.innerHTML = isVisible
      ? `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>`
      : `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/><line x1="1" y1="1" x2="23" y2="23"/></svg>`;
    btn.title = isVisible ? '显示 API Key' : '隐藏 API Key';
  }
}

function renderOutline() {
  if (!vditor) return;
  const list = document.getElementById('outlineList');
  if (!list) return;

  const v = vditor.vditor || vditor;
  const mode = v.currentMode || 'sv';
  let contentEl = null;

  if (mode === 'sv' && v.preview?.previewElement) {
    contentEl = v.preview.previewElement;
  } else if ((mode === 'wysiwyg' || mode === 'ir') && v[mode]?.element) {
    contentEl = v[mode].element;
  } else if (v.preview?.previewElement) {
    contentEl = v.preview.previewElement;
  }

  if (!contentEl) {
    list.innerHTML = '<div class="file-item" style="opacity:0.5;cursor:default;font-size:11px;">暂无标题</div>';
    return;
  }

  const headings = Array.from(contentEl.querySelectorAll('h1, h2, h3, h4, h5, h6'));
  if (!headings.length) {
    list.innerHTML = '<div class="file-item" style="opacity:0.5;cursor:default;font-size:11px;">暂无标题</div>';
    return;
  }

  list._headings = headings;

  let html = '<div class="outline-list-inner">';
  headings.forEach((h, i) => {
    const level = parseInt(h.tagName[1]);
    const text = h.textContent || '';
    html += `<div class="outline-item level-${level}" data-index="${i}">${escapeHtml(text)}</div>`;
  });
  html += '</div>';

  list.innerHTML = html;
  list._outlineItems = Array.from(list.querySelectorAll('.outline-item'));

  list.querySelectorAll('.outline-item').forEach(item => {
    item.addEventListener('click', (e) => {
      e.preventDefault();
      const idx = parseInt(item.dataset.index);
      const headings = list._headings;
      if (!headings || !headings[idx]) return;
      const heading = headings[idx];

      const v = vditor.vditor || vditor;
      const mode = v?.currentMode || 'sv';

      if (mode === 'sv') {
        const sv = document.querySelector('.vditor-sv');
        if (sv) {
          const markers = Array.from(sv.querySelectorAll('[data-type="heading-marker"]'));
          if (markers[idx]) {
            const top = getRelativeOffset(markers[idx], sv);
            sv.scrollTop = Math.max(0, top - 20); // small padding
          }
        }
      } else {
        heading.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }

      if (list._outlineItems) {
        list._outlineItems.forEach(el => el.classList.remove('active'));
      }
      item.classList.add('active');
    });
  });

  // Pre-calculate heading offsets for fast scroll tracking
  const scrollContainer = getScrollContainer();
  if (scrollContainer) {
    list._headingOffsets = headings.map(h => getRelativeOffset(h, scrollContainer));
  }

  bindOutlineScroll();
  updateOutlineHighlight();
}

let _outlineScrollHandlers = [];

function getScrollContainer() {
  const v = vditor.vditor || vditor;
  const mode = v?.currentMode || 'sv';

  if (mode === 'sv') {
    // Return editor area (not preview) - highlight follows editor scroll
    return document.querySelector('.vditor-sv');
  } else if (mode === 'wysiwyg') {
    return document.querySelector('.vditor-wysiwyg');
  } else if (mode === 'ir') {
    return document.querySelector('.vditor-ir');
  }
  return null;
}

function getRelativeOffset(element, ancestor) {
  const elementRect = element.getBoundingClientRect();
  const ancestorRect = ancestor.getBoundingClientRect();
  return elementRect.top - ancestorRect.top + ancestor.scrollTop;
}

function updateOutlineHighlight() {
  if (!vditor) return;
  const list = document.getElementById('outlineList');
  if (!list) return;

  const headings = list._headings;
  if (!headings || !headings.length) return;

  const v = vditor.vditor || vditor;
  const mode = v?.currentMode || 'sv';
  let activeIndex = 0;

  if (mode === 'sv') {
    // SV mode: find the first visible heading marker in editor viewport
    const sv = document.querySelector('.vditor-sv');
    if (!sv) return;

    const markers = Array.from(sv.querySelectorAll('[data-type="heading-marker"]'));
    if (!markers.length) return;

    const svRect = sv.getBoundingClientRect();
    const svTop = svRect.top + 8; // small padding

    for (let i = 0; i < markers.length; i++) {
      const markerRect = markers[i].getBoundingClientRect();
      if (markerRect.top >= svTop) {
        activeIndex = i;
        break;
      }
    }

    // If all markers are above viewport, use last one
    const lastMarker = markers[markers.length - 1];
    if (lastMarker && lastMarker.getBoundingClientRect().bottom < svTop) {
      activeIndex = markers.length - 1;
    }

    activeIndex = Math.min(activeIndex, headings.length - 1);
  } else {
    // wysiwyg/ir: use editor scroll position with heading offsets
    const scrollContainer = mode === 'wysiwyg'
      ? document.querySelector('.vditor-wysiwyg')
      : document.querySelector('.vditor-ir');

    if (scrollContainer) {
      let offsets = list._headingOffsets;
      if (!offsets || offsets.length !== headings.length) {
        offsets = headings.map(h => getRelativeOffset(h, scrollContainer));
        list._headingOffsets = offsets;
      }

      const scrollTop = scrollContainer.scrollTop;
      let left = 0, right = offsets.length - 1;
      while (left <= right) {
        const mid = (left + right) >> 1;
        if (offsets[mid] <= scrollTop) {
          activeIndex = mid;
          left = mid + 1;
        } else {
          right = mid - 1;
        }
      }
    }
  }

  const items = list._outlineItems;
  if (items) {
    items.forEach((el, i) => el.classList.toggle('active', i === activeIndex));
  }
}

function bindOutlineScroll() {
  // Clean up old scroll handlers
  if (_outlineScrollHandlers.length) {
    _outlineScrollHandlers.forEach(({ el, fn }) => el.removeEventListener('scroll', fn));
    _outlineScrollHandlers = [];
  }

  const scrollContainer = getScrollContainer();
  if (!scrollContainer) return;

  let ticking = false;
  const handler = () => {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(() => {
      updateOutlineHighlight();
      ticking = false;
    });
  };

  scrollContainer.addEventListener('scroll', handler, { passive: true });
  _outlineScrollHandlers.push({ el: scrollContainer, fn: handler });

  // Clear cached offsets on resize so highlight stays accurate
  if (!window._outlineResizeBound) {
    window._outlineResizeBound = true;
    let resizeTicking = false;
    window.addEventListener('resize', () => {
      if (resizeTicking) return;
      resizeTicking = true;
      requestAnimationFrame(() => {
        const list = document.getElementById('outlineList');
        if (list) list._headingOffsets = null;
        resizeTicking = false;
      });
    });
  }
}

function initAIChatUI() {
  const box = document.getElementById('aiChatMessages');
  const input = document.getElementById('aiChatInput');
  if (!box || !input) return;
  loadAIChat();
  renderAIChat();
  renderAITemplates();
  // Restore collapsed state
  if (CONFIG.aiTemplatesCollapsed) {
    aiTemplatesCollapsed = true;
    const content = document.getElementById('aiTemplatesContent');
    const chevron = document.getElementById('aiTemplatesChevron');
    if (content) content.classList.add('collapsed');
    if (chevron) chevron.classList.add('collapsed');
  }
  // Bind once
  if (!input.dataset.bound) {
    input.dataset.bound = '1';
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendAIChat();
      }
    });
    input.addEventListener('input', () => {
      input.style.height = 'auto';
      input.style.height = Math.min(input.scrollHeight, 140) + 'px';
    });
  }
  // Event delegation for copy buttons
  const msgs = document.getElementById('aiChatMessages');
  if (msgs && !msgs.dataset.bound) {
    msgs.dataset.bound = '1';
    msgs.addEventListener('click', (e) => {
      const btn = e.target.closest('.copy-btn');
      if (btn) {
        e.stopPropagation();
        const bubble = btn.closest('.ai-bubble');
        const text = bubble?.getAttribute('data-copy') || bubble?.textContent || '';
        navigator.clipboard.writeText(text);
      }
    });
    // Scroll detection — show scroll-to-bottom button when not at bottom
    msgs.addEventListener('scroll', () => {
      const btn = document.getElementById('aiScrollBottom');
      if (!btn) return;
      const atBottom = msgs.scrollHeight - msgs.scrollTop - msgs.clientHeight < 120;
      btn.classList.toggle('visible', !atBottom);
    });
  }
}

function loadAIChat() {
  try {
    const raw = localStorage.getItem('ai-chat-global');
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) aiChatMessages = parsed.filter(m => m && m.role && typeof m.content === 'string');
    }
  } catch (e) {}
}

function saveAIChat() {
  try {
    localStorage.setItem('ai-chat-global', JSON.stringify(aiChatMessages.slice(-80))); // cap history
  } catch (e) {}
}

function clearAIChat() {
  closeAIActions();
  if (aiChatInFlight) { stopAIChat(); setTimeout(() => clearAIChat(), 100); return; }
  aiChatMessages = [];
  saveAIChat();
  renderAIChat();
  const box = document.getElementById('aiChatMessages');
  if (box) box.innerHTML = '';
  flashStatus('会话已清空');
}

function mdToHtml(md) {
  if (!md) return '';
  try {
    return vditor?.vditor?.lute?.Md2HTML(md) || escapeHtml(md).replace(/\n/g, '<br>');
  } catch (e) {
    return escapeHtml(md).replace(/\n/g, '<br>');
  }
}

function appendAIChat(role, content) {
  aiChatMessages.push({ role, content: String(content || '') });
  saveAIChat();
  // Append one DOM node instead of full re-render
  appendMessageDOM(role, String(content || ''));
}

function renderAIChat() {
  const box = document.getElementById('aiChatMessages');
  if (!box) return;
  if (aiChatMessages.length === 0) {
    box.innerHTML = `<div class="ai-empty">
      <div class="ai-empty-icon">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>
        </svg>
      </div>
      <div class="ai-empty-title">需要帮助？</div>
      <div class="ai-empty-hint">输入问题或选中文字使用 AI 功能</div>
    </div>`;
    return;
  }

  const formatTime = (timestamp) => {
    const d = new Date(timestamp);
    const now = new Date();
    const isToday = d.toDateString() === now.toDateString();
    const h = d.getHours().toString().padStart(2, '0');
    const m = d.getMinutes().toString().padStart(2, '0');
    if (isToday) return `${h}:${m}`;
    const md = `${d.getMonth() + 1}/${d.getDate()}`;
    return `${md} ${h}:${m}`;
  };

  const filtered = aiChatMessages.filter(m => m.role !== 'system');
  const lastAssistantIdx = filtered.map((m, i) => m.role === 'assistant' ? i : -1).filter(i => i !== -1).pop();
  const html = filtered
    .map((m, idx) => {
      const roleClass = m.role === 'assistant' ? 'assistant' : 'user';
      const body = m.role === 'assistant' ? mdToHtml(m.content) : escapeHtml(m.content).replace(/\n/g, '<br>');
      const timeStr = formatTime(m.timestamp || Date.now());
      const dataAttr = m.role === 'assistant' && m.content ? ` data-copy="${escapeHtml(m.content).replace(/"/g, '&quot;')}"` : '';
      const regenBtn = m.role === 'assistant' && idx === lastAssistantIdx
        ? `<button class="ai-regen-btn" onclick="regenerateAIChat()" title="重新生成"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0114.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0020.49 15"/></svg></button>`
        : '';
      return `<div class="ai-msg ${roleClass}"><div class="ai-msg-time">${timeStr}${regenBtn}</div><div class="ai-bubble"${dataAttr}>${body}</div></div>`;
    })
    .join('');
  box.innerHTML = html;
  box.querySelectorAll('.ai-bubble[data-copy]').forEach(bubble => {
    if (!bubble.querySelector('.copy-btn')) {
      const btn = document.createElement('button');
      btn.className = 'copy-btn';
      btn.textContent = '复制';
      btn.onclick = (e) => { e.stopPropagation(); navigator.clipboard.writeText(bubble.dataset.copy); };
      bubble.append(btn);
    }
  });
  // Add copy buttons to code blocks
  box.querySelectorAll('.ai-bubble pre').forEach(pre => {
    if (!pre.querySelector('.ai-code-copy')) {
      const code = pre.querySelector('code');
      const text = code ? code.textContent : pre.textContent;
      const btn = document.createElement('button');
      btn.className = 'ai-code-copy';
      btn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"/></svg>';
      btn.title = '复制代码';
      btn.onclick = (e) => { e.stopPropagation(); navigator.clipboard.writeText(text); flashStatus('代码已复制'); };
      pre.style.position = 'relative';
      pre.append(btn);
    }
  });
  box.scrollTop = box.scrollHeight;
}

// Append a single message DOM node (no full re-render)
function appendMessageDOM(role, content) {
  const box = document.getElementById('aiChatMessages');
  if (!box) return;
  const empty = box.querySelector('.ai-empty');
  if (empty) empty.remove();

  const div = document.createElement('div');
  div.className = `ai-msg ${role === 'assistant' ? 'assistant streaming' : 'user'}`;

  if (role === 'assistant' && !content) {
    div.innerHTML = `<div class="ai-bubble"><div class="typing-dots"><span></span><span></span><span></span></div></div>`;
  } else {
    const html = role === 'assistant' ? mdToHtml(content) : escapeHtml(content).replace(/\n/g, '<br>');
    const time = new Date();
    const h = time.getHours().toString().padStart(2, '0');
    const m = time.getMinutes().toString().padStart(2, '0');
    div.innerHTML = `<div class="ai-msg-time">${h}:${m}</div><div class="ai-bubble">${html}</div>`;
    if (role === 'assistant' && content) {
      div.classList.remove('streaming');
      const btn = document.createElement('button');
      btn.className = 'copy-btn';
      btn.textContent = '复制';
      btn.onclick = (e) => { e.stopPropagation(); navigator.clipboard.writeText(content); };
      div.querySelector('.ai-bubble').append(btn);
    }
  }
  box.appendChild(div);
  box.scrollTop = box.scrollHeight;
}

// Update the last assistant message DOM in place (for streaming)
function updateLastAssistantDOM(content) {
  const box = document.getElementById('aiChatMessages');
  if (!box) return;
  const msgs = box.querySelectorAll('.ai-msg');
  if (!msgs.length) return;
  const last = msgs[msgs.length - 1];
  last.classList.add('streaming');
  const bubble = last.querySelector('.ai-bubble');
  if (bubble) bubble.innerHTML = escapeHtml(content).replace(/\n/g, '<br>');
  box.scrollTop = box.scrollHeight;
}

function updateLastAssistantMD(content) {
  const box = document.getElementById('aiChatMessages');
  if (!box) return;
  const msgs = box.querySelectorAll('.ai-msg');
  if (!msgs.length) return;
  const last = msgs[msgs.length - 1];
  last.classList.remove('streaming');
  const bubble = last.querySelector('.ai-bubble');
  if (bubble) {
    bubble.innerHTML = mdToHtml(content);
    bubble.setAttribute('data-copy', content);
    if (!bubble.querySelector('.copy-btn') && content) {
      const btn = document.createElement('button');
      btn.className = 'copy-btn';
      btn.textContent = '复制';
      btn.onclick = (e) => { e.stopPropagation(); navigator.clipboard.writeText(content); };
      bubble.prepend(btn);
    }
    // Add copy buttons to code blocks
    bubble.querySelectorAll('pre').forEach(pre => {
      if (!pre.querySelector('.ai-code-copy')) {
        const code = pre.querySelector('code');
        const text = code ? code.textContent : pre.textContent;
        const btn = document.createElement('button');
        btn.className = 'ai-code-copy';
        btn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1"/></svg>';
        btn.title = '复制代码';
        btn.onclick = (e) => { e.stopPropagation(); navigator.clipboard.writeText(text); flashStatus('代码已复制'); };
        pre.style.position = 'relative';
        pre.append(btn);
      }
    });
    // Add regen button if this is the last assistant message
    const allMsgs = box.querySelectorAll('.ai-msg');
    const lastMsg = allMsgs[allMsgs.length - 1];
    const timeDiv = lastMsg?.querySelector('.ai-msg-time');
    if (timeDiv && !timeDiv.querySelector('.ai-regen-btn')) {
      const regen = document.createElement('button');
      regen.className = 'ai-regen-btn';
      regen.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0114.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0020.49 15"/></svg>';
      regen.title = '重新生成';
      regen.onclick = () => regenerateAIChat();
      timeDiv.append(regen);
    }
  }
}

function scrollAIChatToBottom() {
  const box = document.getElementById('aiChatMessages');
  if (!box) return;
  box.scrollTo({ top: box.scrollHeight, behavior: 'smooth' });
  const btn = document.getElementById('aiScrollBottom');
  if (btn) btn.classList.remove('visible');
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/\n/g, '<br>');
}

function getAIChatContextAppendix() {
  const useSel = CONFIG.aiUseSelection;
  const useNote = CONFIG.aiUseNote;
  const parts = [];

  if (useSel) {
    const sel = window.getSelection()?.toString()?.trim();
    if (sel) parts.push(`【选中文本】\n${sel}`);
  }
  if (useNote && vditor) {
    const md = vditor.getValue()?.trim();
    if (md) parts.push(`【当前笔记(全文)】\n${md}`);
  }
  return parts.length ? '\n\n' + parts.join('\n\n') : '';
}

async function stopAIChat() {
  aiChatAbort = true;
}

async function sendAIChat(textOverride) {
  if (aiChatInFlight) return;
  const input = document.getElementById('aiChatInput');
  const sendBtn = document.getElementById('aiChatSend');
  const stopBtn = document.getElementById('aiChatStop');
  const text = (textOverride != null ? String(textOverride) : (input?.value || '')).trim();
  if (!text) return;

  if (textOverride == null && input) {
    input.value = '';
    input.style.height = 'auto';
  }

  appendAIChat('user', text);

  aiChatInFlight = true;
  aiChatAbort = false;
  if (sendBtn) sendBtn.disabled = true;
  if (stopBtn) stopBtn.style.display = 'inline-flex';
  const box = document.getElementById('aiChatMessages');

  // Add a placeholder assistant message for streaming update.
  const placeholderIndex = aiChatMessages.length;
  aiChatMessages.push({ role: 'assistant', content: '' });
  appendMessageDOM('assistant', '');

  try {
    const appendix = getAIChatContextAppendix();
    const result = await callAIChat(text + appendix, { stream: true, placeholderIndex });
    if (result != null) {
      aiChatMessages[placeholderIndex].content = result;
      saveAIChat();
      updateLastAssistantMD(result);
    }
    updateAIStatus('ok');
  } catch (err) {
    console.error('AI chat failed:', err);
    aiChatMessages[placeholderIndex].content = '请求失败: ' + (err?.message || String(err));
    saveAIChat();
    renderAIChat();
    updateAIStatus('error');
  } finally {
    aiChatInFlight = false;
    aiChatAbort = false;
    if (sendBtn) sendBtn.disabled = false;
    if (stopBtn) stopBtn.style.display = 'none';
    if (box) box.scrollTop = box.scrollHeight;
  }
}

// Regenerate last assistant response
function regenerateAIChat() {
  if (aiChatInFlight) { flashStatus('请等待 AI 响应完成'); return; }
  // Find last assistant message and its preceding user message
  let lastAssistantIndex = -1;
  let lastUserIndex = -1;
  for (let i = aiChatMessages.length - 1; i >= 0; i--) {
    if (aiChatMessages[i].role === 'assistant' && lastAssistantIndex === -1) {
      lastAssistantIndex = i;
    } else if (aiChatMessages[i].role === 'user' && lastUserIndex === -1) {
      lastUserIndex = i;
      break;
    }
  }
  if (lastUserIndex === -1) { flashStatus('没有可重新生成的对话'); return; }
  // Remove last assistant if exists
  if (lastAssistantIndex !== -1) {
    aiChatMessages.splice(lastAssistantIndex, 1);
  }
  saveAIChat();
  renderAIChat();
  // Re-send the user message
  const userMsg = aiChatMessages[lastUserIndex].content;
  sendAIChat(userMsg);
}

// --- AI Quick Actions (panel "+" menu) ---

function closeAIActions() {
  const dd = document.querySelector('.ai-actions-dropdown');
  if (dd) dd.classList.remove('open');
}

function getAITargetText() {
  const sel = window.getSelection()?.toString()?.trim();
  if (sel) return sel;
  if (vditor) return (vditor.getValue() || '').trim();
  return '';
}

function aiChatTranslate() {
  closeAIActions();
  if (aiChatInFlight) { flashStatus('请等待 AI 响应完成'); return; }
  const text = truncateSelection(getAITargetText());
  if (!text) { flashStatus('未找到要翻译的内容'); return; }
  sendAIChat(`把以下内容翻译成中文，只输出译文：\n\n${text}`);
}

function aiChatSummarize() {
  closeAIActions();
  if (aiChatInFlight) { flashStatus('请等待 AI 响应完成'); return; }
  const text = truncateSelection(getAITargetText());
  if (!text) { flashStatus('未找到要摘要的内容'); return; }
  sendAIChat(`请总结以下内容的要点（条目化输出）：\n\n${text}`);
}

function aiChatOCR() {
  closeAIActions();
  if (aiChatInFlight) { flashStatus('请等待 AI 响应完成'); return; }
  const input = document.getElementById('ocrFileInput');
  if (input) input.click();
}

// --- Additional small-model-friendly actions ---
function aiChatFixGrammar() {
  closeAIActions();
  if (aiChatInFlight) { flashStatus('请等待 AI 响应完成'); return; }
  const text = truncateSelection(getAITargetText());
  if (!text) { flashStatus('未找到文本'); return; }
  sendAIChat(`修正以下文本中的错别字、标点和语法错误，只输出修正后的文本，不要解释：\n\n${text}`);
}

function aiChatSimplify() {
  closeAIActions();
  if (aiChatInFlight) { flashStatus('请等待 AI 响应完成'); return; }
  const text = truncateSelection(getAITargetText());
  if (!text) { flashStatus('未找到文本'); return; }
  sendAIChat(`精简以下文本，删除冗余词句，保留核心信息，只输出精简后的文本：\n\n${text}`);
}

function aiChatContinue() {
  closeAIActions();
  if (aiChatInFlight) { flashStatus('请等待 AI 响应完成'); return; }
  const text = truncateSelection(getAITargetText());
  if (!text) { flashStatus('未找到文本'); return; }
  sendAIChat(`从以下文本自然地续写一段，保持风格一致，只输出续写内容：\n\n${text}`);
}

function aiChatToBullets() {
  closeAIActions();
  if (aiChatInFlight) { flashStatus('请等待 AI 响应完成'); return; }
  const text = truncateSelection(getAITargetText());
  if (!text) { flashStatus('未找到文本'); return; }
  sendAIChat(`将以下内容整理成 markdown 无序列表，每条简洁明了，只输出列表：\n\n${text}`);
}

// --- Quick Templates ---
const DEFAULT_AI_TEMPLATES = [
  { label: '修正错别字', shortcut: 'Alt+1', prompt: '修正以下文本中的错别字、标点和语法错误，只输出修正后的文本：' },
  { label: '精简文字', shortcut: 'Alt+2', prompt: '精简以下文本，删除冗余，保留核心信息，只输出精简结果：' },
  { label: '中译英', shortcut: 'Alt+3', prompt: '将以下中文翻译成英文，只输出译文：' },
  { label: '英译中', shortcut: 'Alt+4', prompt: '将以下英文翻译成中文，只输出译文：' },
  { label: '转为列表', shortcut: 'Alt+5', prompt: '将以下内容整理成 markdown 无序列表：' },
  { label: '生成标题', shortcut: 'Alt+6', prompt: '为以下内容生成3个简洁准确的标题，只输出标题列表：' },
  { label: '解释代码', shortcut: 'Alt+7', prompt: '解释以下代码的功能和关键逻辑，用中文回答：' },
  { label: '润色改写', shortcut: 'Alt+8', prompt: '润色以下文本，使其更流畅自然，保持原意，只输出润色结果：' },
];

function getAITemplates() {
  return CONFIG.aiTemplates || [...DEFAULT_AI_TEMPLATES];
}

function renderAITemplates() {
  const list = document.getElementById('aiTemplatesList');
  if (!list) return;
  const templates = getAITemplates();
  if (templates.length === 0) {
    list.innerHTML = '<div style="padding:6px 4px;font-size:11px;color:var(--text-secondary);opacity:0.5;text-align:center;">暂无模板</div>';
    return;
  }
  list.innerHTML = templates.map((t, i) =>
    `<div class="ai-template-chip" onclick="window.sendAITemplate(${i})" title="${t.prompt.replace(/"/g, '&quot;')}">
      <span>${t.label}</span>
      <span class="ai-template-shortcut">${t.shortcut}</span>
    </div>`
  ).join('');
}

window.sendAITemplate = function(idx) {
  if (aiChatInFlight) return;
  const templates = getAITemplates();
  const t = templates[idx];
  if (!t) return;
  const text = getAITargetText();
  if (!text) { flashStatus('请先选中文本或在编辑器中输入内容'); return; }
  sendAIChat(t.prompt + '\n\n' + text);
};

// Collapsible templates
let aiTemplatesCollapsed = false;
function toggleAITemplates() {
  aiTemplatesCollapsed = !aiTemplatesCollapsed;
  const content = document.getElementById('aiTemplatesContent');
  const chevron = document.getElementById('aiTemplatesChevron');
  if (content) content.classList.toggle('collapsed', aiTemplatesCollapsed);
  if (chevron) chevron.classList.toggle('collapsed', aiTemplatesCollapsed);
  CONFIG.aiTemplatesCollapsed = aiTemplatesCollapsed;
  saveSettings();
}

// --- AI Template Management (Settings) ---
let aiTemplateEditingIndex = -1;

function renderAITemplateSettings() {
  const list = document.getElementById('aiTemplateSettingsList');
  if (!list) return;
  const templates = getAITemplates();
  if (templates.length === 0) {
    list.innerHTML = '<div style="padding:8px;font-size:13px;color:var(--text-secondary);opacity:0.6;text-align:center;">暂无自定义模板，点击"添加模板"创建</div>';
    return;
  }
  list.innerHTML = templates.map((t, i) =>
    `<div style="display:flex;align-items:center;justify-content:space-between;padding:6px 8px;border:1px solid var(--border-color);border-radius:6px;background:var(--bg-editor);">
      <div style="flex:1;min-width:0;">
        <div style="font-size:13px;font-weight:500;color:var(--text-primary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${t.label}</div>
        <div style="font-size:11px;color:var(--text-secondary);opacity:0.7;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:1px;">${t.shortcut} · ${t.prompt}</div>
      </div>
      <div style="display:flex;gap:4px;flex-shrink:0;margin-left:8px;">
        <button class="btn btn-icon" style="width:26px;height:26px;" onclick="editAITemplate(${i})" title="编辑"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg></button>
        <button class="btn btn-icon" style="width:26px;height:26px;color:var(--text-secondary);" onclick="deleteAITemplate(${i})" title="删除"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg></button>
      </div>
    </div>`
  ).join('');
}

function addNewAITemplate() {
  aiTemplateEditingIndex = -1;
  const form = document.getElementById('aiTemplateEditForm');
  const label = document.getElementById('aiTemplateEditLabel');
  const shortcut = document.getElementById('aiTemplateEditShortcut');
  const prompt = document.getElementById('aiTemplateEditPrompt');
  if (!form) return;
  if (label) label.value = '';
  if (shortcut) shortcut.value = '';
  if (prompt) prompt.value = '';
  form.style.display = 'flex';
  if (label) label.focus();
}

function editAITemplate(idx) {
  const templates = getAITemplates();
  const t = templates[idx];
  if (!t) return;
  aiTemplateEditingIndex = idx;
  const form = document.getElementById('aiTemplateEditForm');
  const label = document.getElementById('aiTemplateEditLabel');
  const shortcut = document.getElementById('aiTemplateEditShortcut');
  const prompt = document.getElementById('aiTemplateEditPrompt');
  if (!form) return;
  if (label) label.value = t.label;
  if (shortcut) shortcut.value = t.shortcut;
  if (prompt) prompt.value = t.prompt;
  form.style.display = 'flex';
  if (label) label.focus();
}

function saveEditAITemplate() {
  const label = document.getElementById('aiTemplateEditLabel')?.value?.trim();
  const shortcut = document.getElementById('aiTemplateEditShortcut')?.value?.trim();
  const prompt = document.getElementById('aiTemplateEditPrompt')?.value?.trim();
  if (!label || !prompt) {
    flashStatus('请填写模板名称和提示词');
    return;
  }
  const templates = getAITemplates();
  const newTemplate = { label, shortcut: shortcut || '', prompt };
  if (aiTemplateEditingIndex >= 0) {
    templates[aiTemplateEditingIndex] = newTemplate;
  } else {
    templates.push(newTemplate);
  }
  CONFIG.aiTemplates = templates;
  saveSettings();
  renderAITemplateSettings();
  renderAITemplates();
  cancelEditAITemplate();
  flashStatus('模板已保存');
}

function cancelEditAITemplate() {
  const form = document.getElementById('aiTemplateEditForm');
  if (form) form.style.display = 'none';
  aiTemplateEditingIndex = -1;
}

function deleteAITemplate(idx) {
  const templates = getAITemplates();
  if (idx < 0 || idx >= templates.length) return;
  if (!confirm(`确定要删除模板 "${templates[idx].label}" 吗？`)) return;
  templates.splice(idx, 1);
  CONFIG.aiTemplates = templates;
  saveSettings();
  renderAITemplateSettings();
  renderAITemplates();
  flashStatus('模板已删除');
}

function resetAITemplates() {
  if (!confirm('确定要恢复默认模板吗？所有自定义修改将丢失。')) return;
  CONFIG.aiTemplates = null;
  saveSettings();
  renderAITemplateSettings();
  renderAITemplates();
  flashStatus('已恢复默认模板');
}

async function handleOCRFile(input) {
  const file = input?.files?.[0];
  if (input) input.value = '';
  if (!file) return;
  if (aiChatInFlight) { flashStatus('请等待 AI 响应完成'); return; }

  const provider = CONFIG.aiProvider;
  if (!provider) { flashStatus('请先在 AI 设置中选择 Provider'); return; }

  try {
    const buf = await file.arrayBuffer();
    const base64 = window.api.bufferToBase64(buf);
    const mime = file.type || 'image/png';
    const dataUri = `data:${mime};base64,${base64}`;

    appendAIChat('user', `[OCR 图片: ${file.name}]`);

    aiChatInFlight = true;
    aiChatAbort = false;
    const sendBtn = document.getElementById('aiChatSend');
    if (sendBtn) sendBtn.title = '识别中...';

    const placeholderIndex = aiChatMessages.length;
    aiChatMessages.push({ role: 'assistant', content: '' });
    appendMessageDOM('assistant', '');

    const prompt = '请提取图片中的所有文字，保留合理的换行，只输出识别出的文字，不要解释。';
    const result = await callAIVision(dataUri, prompt);
    aiChatMessages[placeholderIndex].content = result;
    saveAIChat();
    updateLastAssistantMD(result);
    updateAIStatus('ok');
    flashStatus('✓ OCR 完成');
  } catch (err) {
    console.error('OCR failed:', err);
    const idx = aiChatMessages.length - 1;
    const last = aiChatMessages[idx];
    if (last && last.role === 'assistant' && !last.content) {
      last.content = 'OCR 失败: ' + (err?.message || String(err));
      saveAIChat();
      updateLastAssistantMD(last.content);
    } else {
      flashStatus('OCR 失败: ' + (err?.message || String(err)));
    }
    updateAIStatus('error');
  } finally {
    aiChatInFlight = false;
    aiChatAbort = false;
    const sendBtn = document.getElementById('aiChatSend');
    if (sendBtn) sendBtn.title = '发送';
  }
}

async function callAIVision(imageDataUri, promptText) {
  const provider = CONFIG.aiProvider;
  const apiKey = CONFIG.aiApiKey;
  const customEndpoint = CONFIG.aiEndpoint;
  const modelInput = CONFIG.aiModel;

  const p = apiProviders[provider];
  if (!p) throw new Error('未选择 Provider');
  const baseUrl = customEndpoint || p.url;
  if (!baseUrl) throw new Error('请填写 API 地址');
  const model = modelInput || p.model;
  if (!model) throw new Error('请填写模型名称');

  const url = `${baseUrl}/chat/completions`;
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;

  const body = {
    model,
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: promptText },
        { type: 'image_url', image_url: { url: imageDataUri } }
      ]
    }],
    stream: false
  };

  const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`请求失败 (${res.status}): ${errText.slice(0, 300)}`);
  }
  const data = await res.json();
  return data.choices?.[0]?.message?.content || '无响应';
}

function showLinkPicker() {
  // Collect all note names
  const noteNames = new Set();
  allFiles.forEach(f => {
    if (f.match(/\.(md|markdown)$/i)) {
      noteNames.add(path.basename(f, path.extname(f)));
    }
  });
  tabs.forEach((tab) => {
    const name = tab.filePath ? path.basename(tab.filePath, path.extname(tab.filePath)) : tab.title;
    if (name !== '未命名') noteNames.add(name);
  });

  // Remove existing picker
  const existing = document.getElementById('linkPicker');
  if (existing) {
    if (existing._cleanupDrag) existing._cleanupDrag();
    existing.remove();
  }

  const sorted = Array.from(noteNames).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
  const picker = document.createElement('div');
  picker.id = 'linkPicker';
  picker.className = 'link-picker';
  picker.innerHTML = `
    <div class="link-picker-header" id="linkPickerHeader">
      <span>关联笔记</span>
      <button onclick="document.getElementById('linkPicker')._cleanupDrag();document.getElementById('linkPicker').remove()" style="border:none;background:none;cursor:pointer;font-size:14px;color:var(--text-secondary)">✕</button>
    </div>
    <input type="text" class="input-field" placeholder="搜索笔记..." style="width:calc(100% - 16px);margin:8px;" oninput="filterLinkPicker(this.value)" />
    <div class="link-picker-list" id="linkPickerList">
      ${sorted.map(n => `<div class="link-picker-item" data-name="${n}" onclick="insertLink('${n.replace(/'/g, "\\'")}')">${n}</div>`).join('')}
    </div>
  `;
  document.body.appendChild(picker);
  picker._cleanupDrag = makeDraggable(picker, document.getElementById('linkPickerHeader'));
}

function filterLinkPicker(query) {
  const items = document.querySelectorAll('.link-picker-item');
  const q = query.toLowerCase();
  items.forEach(el => {
    el.style.display = el.dataset.name.toLowerCase().includes(q) ? 'block' : 'none';
  });
}

function insertLink(noteName) {
  if (vditor) {
    vditor.insertValue(`[[${noteName}]]`);
    document.getElementById('linkPicker')?.remove();
    flashStatus(`已关联: ${noteName}`);
  }
}

// --- Helpers ---

function hideSplash() {
  const splash = document.getElementById('splash');
  if (!splash || splash._hiding) return;
  splash._hiding = true;
  splash.classList.add('fading');
  setTimeout(() => {
    if (splash.parentNode) splash.remove();
  }, 500);
}

function updateTitle(tab) {
  const name = tab.title || 'Vditor Editor';
  document.getElementById('windowTitle').textContent = name.slice(0, 14);
  document.title = name;
}

function updateStatus() {
  if (!vditor || !activeTabId || isSwitching) return;
  
  const content = vditor.getValue();
  
  // Fast path: content unchanged
  if (content === lastContent) return;
  
  lastContent = content;
  const tab = tabs.get(activeTabId);
  if (!tab) return;
  
  // Update modified state
  if (tab.content !== content && !tab.modified) {
    tab.modified = true;
    const tabEl = document.querySelector(`.tab[data-id="${activeTabId}"]`);
    if (tabEl) tabEl.classList.add('dirty');
    updateTitle(tab);
  }
  
  // Update word/line count
  const len = content.length;
  const lines = content.split('\n').length;
  document.getElementById('wordCount').textContent = `${len} 字`;
  document.getElementById('lineCount').textContent = `${lines} 行`;

  // Debounced outline refresh (only when panel is visible)
  if (isOutlinePanelVisible()) {
    clearTimeout(updateStatus._outlineTimer);
    updateStatus._outlineTimer = setTimeout(() => renderOutline(), 400);
  }
}

// --- Save All Before Close ---

async function saveAllDirtyTabs() {
  // Sync current tab content first
  if (activeTabId && vditor) {
    const cur = tabs.get(activeTabId);
    if (cur) cur.content = vditor.getValue();
  }

  const saves = [];
  for (const [id, tab] of tabs) {
    if (tab.modified && tab.filePath && !tab.filePath.startsWith('untitled')) {
      saves.push(window.api.invoke('save-current-file', tab.filePath, tab.content));
    }
  }
  if (saves.length) await Promise.all(saves);

  // Also save unsaved untitled tabs — silently skip (user already had chance to save)
  // Notify main process we're done
  window.api.send('all-tabs-saved');
}

window.api.on('save-all-before-close', () => {
  saveAllDirtyTabs();
});

function flashStatus(msg, type) {
  // Infer type from message prefix if not provided
  if (!type) {
    if (/^✗|失败|错误/.test(msg)) type = 'error';
    else if (/^✓|成功|已[一-龥]/.test(msg)) type = 'success';
    else type = 'info';
  }

  // Status-bar text (legacy behavior — keep it; many places rely on this)
  const el = document.getElementById('saveStatus');
  if (el) {
    const old = el.textContent;
    el.textContent = msg;
    el.style.color = type === 'error' ? '#d63b3b' : 'var(--accent-color)';
    clearTimeout(el._flashTimer);
    el._flashTimer = setTimeout(() => {
      el.textContent = old;
      el.style.color = '';
    }, type === 'error' ? 4000 : 2200);
  }

  // Floating toast (subtle, bottom-right)
  showToast(msg, type);
}

const TOAST_ICONS = {
  success: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>',
  error: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
  info: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>',
};

function ensureToastContainer() {
  let c = document.getElementById('toastContainer');
  if (!c) {
    c = document.createElement('div');
    c.id = 'toastContainer';
    c.className = 'toast-container';
    document.body.appendChild(c);
  }
  return c;
}

function showToast(message, type = 'info', duration) {
  const container = ensureToastContainer();
  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;
  // Strip leading status emoji to avoid duplication with icon
  const text = String(message).replace(/^[✓✗⚠！]\s*/, '');
  toast.innerHTML = `
    <span class="toast-icon">${TOAST_ICONS[type] || TOAST_ICONS.info}</span>
    <span class="toast-text">${escapeHtml(text)}</span>
  `;
  container.appendChild(toast);

  requestAnimationFrame(() => toast.classList.add('show'));

  const ms = duration ?? (type === 'error' ? 4000 : 2200);
  const dismiss = () => {
    if (toast._dismissed) return;
    toast._dismissed = true;
    toast.classList.remove('show');
    toast.classList.add('hide');
    setTimeout(() => { if (toast.parentNode) toast.remove(); }, 280);
  };

  toast._timer = setTimeout(dismiss, ms);
  toast.addEventListener('click', () => {
    clearTimeout(toast._timer);
    dismiss();
  });
}

function startAutoSave() {
  if (CONFIG.autoSaveInterval <= 0) return;
  autoSaveTimer = setInterval(() => {
    const tab = tabs.get(activeTabId);
    if (tab && tab.modified && tab.filePath && !tab.filePath.startsWith('untitled')) {
      saveFile();
    }
  }, CONFIG.autoSaveInterval * 1000);
}

// --- Menu Functions ---

function triggerOpenFile() {
  const input = document.getElementById('fileInput');
  input.onchange = async (e) => {
    const file = e.target.files[0];
    if (file) {
      const content = await window.api.invoke('read-file', file.path);
      if (content !== null) handleFileOpen(content, file.path);
    }
    input.value = '';
  };
  input.click();
}

function triggerOpenFolder() {
  const input = document.getElementById('folderInput');
  input.onchange = (e) => {
    const files = e.target.files;
    if (files.length > 0) {
      const folderPath = path.dirname(files[0].path);
      loadFolder(folderPath);
    }
    input.value = '';
  };
  input.click();
}

async function triggerImportWord() {
  const result = await window.api.invoke('import-word-dialog');
  if (result && result.success) {
    const content = result.content;
    const filePath = result.path;
    if (vditor) {
      const id = `imported-${Date.now()}`;
      createTab(id, path.basename(filePath), content);
      flashStatus('Word 文档已导入');
    } else {
      _pendingFileOpen = { content, filePath };
    }
  } else if (result && result.error) {
    flashStatus('导入失败: ' + result.error);
  }
}

function renderMathHTML(html, output) {
  html = html.replace(/<div class="language-math">([\s\S]*?)<\/div>/g, (_, code) => {
    try { return window.katex.renderToString(code.trim(), { displayMode: true, throwOnError: false, output }); }
    catch (e) { return `<div>${code}</div>`; }
  });
  html = html.replace(/<span class="language-math">([\s\S]*?)<\/span>/g, (_, code) => {
    try { return window.katex.renderToString(code.trim(), { displayMode: false, throwOnError: false, output }); }
    catch (e) { return `<span>${code}</span>`; }
  });
  return html;
}

async function convertLocalImagesToBase64(html) {
  const imgRegex = /<img[^>]+src=["'](file:\/\/\/[^"']+)["'][^>]*>/gi;
  const matches = [...html.matchAll(imgRegex)];
  if (matches.length === 0) return html;
  for (const match of matches) {
    const fileUrl = match[1];
    const filePath = (() => {
      const raw = fileUrl.replace(/^file:\/\/\//, '').replace(/\//g, '\\');
      if (raw.includes('%')) { try { return decodeURI(raw); } catch (e) {} }
      return raw;
    })();
    try {
      const buf = await window.api.invoke('read-file-binary', filePath);
      if (buf) {
        const ext = path.extname(filePath).toLowerCase();
        const mimeMap = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
                          '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp' };
        const mime = mimeMap[ext] || 'image/png';
        const dataUri = `data:${mime};base64,${window.api.bufferToBase64(buf)}`;
        html = html.replace(match[1], dataUri);
      }
    } catch (e) {}
  }
  return html;
}

function exportPDF() {
  if (!vditor) return;
  flashStatus('正在导出 PDF...');
  const html = renderMathHTML(vditor.getHTML(), 'html');
  const fullHtml = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
    @page { size: A4; margin: 18mm 16mm; }
    html, body { height: auto; }
    body { font-family: "Microsoft YaHei", "PingFang SC", sans-serif; line-height: 1.75; color: #111; }
    h1,h2,h3,h4,h5,h6 { margin: 1.2em 0 0.6em; page-break-after: avoid; }
    p { margin: 0.55em 0; }
    pre { background: #f5f5f5; padding: 12px 14px; border-radius: 6px; overflow-x: auto; page-break-inside: avoid; }
    code { background: #f0f0f0; padding: 2px 6px; border-radius: 3px; font-size: 0.95em; }
    pre code { background: none; padding: 0; }
    table { border-collapse: collapse; width: 100%; margin: 1em 0; }
    th, td { border: 1px solid #ddd; padding: 7px 10px; }
    th { background: #f5f5f5; }
    blockquote { border-left: 4px solid #ddd; margin: 1em 0; padding: 0.5em 1em; color: #555; }
    img { max-width: 100%; }
    a { color: #0a66c2; text-decoration: none; }
    hr { border: 0; border-top: 1px solid #e5e5e5; margin: 1.2em 0; }
  </style></head><body>${html}</body></html>`;

  window.api.invoke('export-pdf', fullHtml)
    .then((result) => {
      if (result) flashStatus('✓ PDF 已导出');
      else flashStatus('已取消');
    })
    .catch((err) => {
      console.error('PDF export failed:', err);
      flashStatus('✗ 导出 PDF 失败');
      alert('导出 PDF 失败：' + (err?.message || String(err)));
    });
}

async function exportWord() {
  if (!vditor) return;
  flashStatus('正在导出 Word...');
  let html = vditor.getHTML();
  // Convert file:/// image URLs to base64 so they embed in docx
  html = await convertLocalImagesToBase64(html);
  html = renderMathHTML(html, 'mathml');
  const fullHtml = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
    body { font-family: "Microsoft YaHei", "PingFang SC", sans-serif; line-height: 1.8; padding: 40px; }
    h1,h2,h3,h4,h5,h6 { margin: 1.2em 0 0.6em; }
    p { margin: 0.5em 0; }
    code { background: #f0f0f0; padding: 2px 6px; border-radius: 3px; font-size: 0.9em; }
    pre { background: #f5f5f5; padding: 16px; border-radius: 6px; overflow-x: auto; }
    pre code { background: none; padding: 0; }
    table { border-collapse: collapse; width: 100%; margin: 1em 0; }
    th, td { border: 1px solid #ddd; padding: 8px 12px; }
    th { background: #f5f5f5; }
    blockquote { border-left: 4px solid #ddd; margin: 1em 0; padding: 0.5em 1em; color: #666; }
    img { max-width: 100%; }
  </style></head><body>${html}</body></html>`;
  try {
    const result = await window.api.invoke('export-docx', fullHtml);
    if (result) flashStatus('✓ Word 已导出');
    else flashStatus('已取消');
  } catch (err) {
    console.error('Word export failed:', err);
    flashStatus('✗ 导出 Word 失败');
    alert('导出 Word 失败：' + (err?.message || String(err)));
  }
}

// --- Vault ---

async function selectVault() {
  const result = await window.api.invoke('select-vault');
  if (result) {
    vaultPath = result;
    loadFolder(vaultPath);
  }
}

// --- PDF Viewer ---

function openPDFViewer() {
  const input = document.getElementById('pdfInput');
  input.onchange = async (e) => {
    const file = e.target.files[0];
    if (file) {
      await window.api.invoke('open-pdf', file.path);
    }
    input.value = '';
  };
  input.click();
}

// --- AI Assistant ---

const apiProviders = {
  lmstudio:     { url: 'http://127.0.0.1:1234/v1', model: '', needsKey: false },
  ollama:       { url: 'http://localhost:11434/v1', model: '', needsKey: false },
  openai:       { url: 'https://api.openai.com/v1', model: 'gpt-4o-mini', needsKey: true },
  deepseek:     { url: 'https://api.deepseek.com/v1', model: 'deepseek-chat', needsKey: true },
  gemini:       { url: '', model: 'gemini-2.0-flash', needsKey: true, special: true },
  zhipu:        { url: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash', needsKey: true },
  tongyi:       { url: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus', needsKey: true },
  moonshot:     { url: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k', needsKey: true },
  siliconflow:  { url: 'https://api.siliconflow.cn/v1', model: 'Qwen/Qwen2.5-7B-Instruct', needsKey: true },
  custom:       { url: '', model: '', needsKey: true }
};

function updateAIStatus(status) {
  const bar = document.getElementById('aiStatusBar');
  // Prefer CONFIG, fall back to DOM (settings panel may not be open)
  const provider = CONFIG.aiProvider || document.getElementById('aiProvider')?.value || '';
  const model = CONFIG.aiModel || document.getElementById('aiModel')?.value || '';
  const providerEl = document.getElementById('aiStatusProvider');
  const modelEl = document.getElementById('aiStatusModel');

  if (bar) bar.dataset.status = status;
  if (providerEl) {
    if (provider) {
      providerEl.textContent = providerMap[provider] || provider;
    } else {
      providerEl.textContent = '';
    }
  }
  if (modelEl) {
    modelEl.style.display = (model && provider) ? '' : 'none';
    modelEl.textContent = model;
  }
}

const providerMap = {
  lmstudio: 'LM Studio', ollama: 'Ollama', openai: 'OpenAI', deepseek: 'DeepSeek',
  gemini: 'Gemini', zhipu: '智谱', tongyi: '通义', moonshot: 'Moonshot',
  siliconflow: '硅基流动', custom: '自定义'
};

document.addEventListener('DOMContentLoaded', () => {
  const provider = document.getElementById('aiProvider');
  const endpoint = document.getElementById('aiEndpoint');
  const apiKey = document.getElementById('aiApiKey');
  const modelField = document.getElementById('aiModel');
  const modelInput = document.getElementById('aiModel');
  const useSel = document.getElementById('aiUseSelection');
  const useNote = document.getElementById('aiUseNote');
  
  const saveAISettings = () => {
    try {
      const settings = {
        provider: provider?.value || CONFIG.aiProvider || '',
        endpoint: endpoint?.value || CONFIG.aiEndpoint || '',
        apiKey: apiKey?.value || CONFIG.aiApiKey || '',
        model: modelInput?.value || CONFIG.aiModel || '',
        useSelection: useSel?.checked ?? true,
        useNote: useNote?.checked ?? false
      };
      localStorage.setItem('vditor-ai-settings', JSON.stringify(settings));
    } catch (e) {}
  };

  const loadAISettings = () => {
    try {
      // Prefer CONFIG (from vditor-settings / settings panel) if available
      if (CONFIG.aiProvider && apiProviders[CONFIG.aiProvider]) {
        if (provider) provider.value = CONFIG.aiProvider;
        if (endpoint) endpoint.value = CONFIG.aiEndpoint || '';
        if (apiKey) apiKey.value = CONFIG.aiApiKey || '';
        if (modelInput) modelInput.value = CONFIG.aiModel || '';
        if (useSel) useSel.checked = CONFIG.aiUseSelection ?? true;
        if (useNote) useNote.checked = CONFIG.aiUseNote ?? false;
        return;
      }
      // Fallback to legacy vditor-ai-settings
      const raw = localStorage.getItem('vditor-ai-settings');
      if (raw) {
        const s = JSON.parse(raw);
        if (s.provider && apiProviders[s.provider] && provider) provider.value = s.provider;
        if (s.endpoint && endpoint) endpoint.value = s.endpoint;
        if (s.apiKey && apiKey) apiKey.value = s.apiKey;
        if (s.model && modelInput) modelInput.value = s.model;
        if (useSel && typeof s.useSelection === 'boolean') useSel.checked = s.useSelection;
        if (useNote && typeof s.useNote === 'boolean') useNote.checked = s.useNote;
      }
    } catch (e) {}
  };

  loadAISettings();
  
  const updateProvider = (isInit = false) => {
    if (!provider) return;
    const p = apiProviders[provider.value];
    if (p) {
      if (!isInit) {
        // Only reset defaults on user-initiated provider change
        if (modelInput) modelInput.value = p.model || '';
        const currentEp = endpoint?.value?.trim() || '';
        const isOldDefault = currentEp === 'http://172.16.21.58:1234/v1';
        if (!currentEp || isOldDefault || currentEp === p.url) {
          if (endpoint) endpoint.value = p.url;
        }
      }
      if (endpoint) endpoint.placeholder = p.url || '输入 API 地址';
      if (apiKey) apiKey.placeholder = p.needsKey ? '输入 API Key' : '本地模型无需 Key';
      if (modelField) modelField.style.display = provider.value === 'custom' ? 'block' : 'none';
    }
    updateAIStatus(provider?.value ? 'ok' : 'idle');
    saveAISettings();
  };

  provider?.addEventListener('change', () => updateProvider(false));
  updateProvider(true);
  updateAIStatus(provider?.value ? 'ok' : 'idle');

  endpoint?.addEventListener('change', saveAISettings);
  apiKey?.addEventListener('change', saveAISettings);
  modelInput?.addEventListener('change', saveAISettings);
  useSel?.addEventListener('change', saveAISettings);
  useNote?.addEventListener('change', saveAISettings);
});

// Chat mode: keeps a global message history and can stream.
async function callAIChat(userText, { stream = true, placeholderIndex } = {}) {
  const provider = CONFIG.aiProvider;
  const apiKey = CONFIG.aiApiKey;
  const customEndpoint = CONFIG.aiEndpoint;
  const modelInput = CONFIG.aiModel;

  const p = apiProviders[provider];
  if (!p) throw new Error('未选择 Provider');
  const baseUrl = customEndpoint || p.url;
  if (!baseUrl && provider !== 'gemini') throw new Error('请填写 API 地址');
  const model = modelInput || p.model;
  if (!model && provider !== 'gemini') throw new Error('请填写模型名称');

  updateAIStatus('busy');

  // Build messages with system prompt
  const messages = [];
  const systemPrompt = (CONFIG.aiSystemPrompt || '').trim();
  if (systemPrompt) {
    messages.push({ role: 'system', content: systemPrompt });
  }
  const history = aiChatMessages
    .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim() !== '')
    .slice(-40)
    .map(m => ({ role: m.role, content: m.content }));
  messages.push(...history);
  if (!messages.length || messages[messages.length - 1].role !== 'user' || messages[messages.length - 1].content !== userText) {
    messages.push({ role: 'user', content: userText });
  }

  // Gemini: separate path
  if (provider === 'gemini') {
    if (!apiKey) throw new Error('Gemini 需要 API Key');
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: userText }] }] })
    });
    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`Gemini (${response.status}): ${errText.slice(0, 200)}`);
    }
    const data = await response.json();
    return data.candidates?.[0]?.content?.parts?.[0]?.text || '无响应';
  }

  const url = `${baseUrl}/chat/completions`;
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;

  const body = {
    model,
    messages,
    stream: !!stream
  };

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body)
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`请求失败 (${res.status}): ${errText}`);
  }

  if (!stream || !res.body) {
    const data = await res.json();
    return data.choices?.[0]?.message?.content || '无响应';
  }

  // SSE stream (OpenAI compatible)
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buf = '';
  let out = '';

  while (true) {
    if (aiChatAbort) { reader.cancel(); break; }
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() || '';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const dataStr = trimmed.slice(5).trim();
      if (!dataStr || dataStr === '[DONE]') continue;
      try {
        const payload = JSON.parse(dataStr);
        const delta = payload.choices?.[0]?.delta?.content;
        if (typeof delta === 'string' && delta) {
          out += delta;
          if (typeof placeholderIndex === 'number' && aiChatMessages[placeholderIndex]) {
            aiChatMessages[placeholderIndex].content = out;
            updateLastAssistantDOM(out);
          }
        }
      } catch (e) {
        // ignore parse errors for partial lines
      }
    }
  }

  return out || '无响应';
}

function makeDraggable(element, handle) {
  let offsetX, offsetY, isDragging = false;
  
  const onMouseDown = (e) => {
    if (e.target.tagName === 'BUTTON') return;
    isDragging = true;
    offsetX = e.clientX - element.offsetLeft;
    offsetY = e.clientY - element.offsetTop;
    element.style.transition = 'none';
  };
  
  const onMouseMove = (e) => {
    if (!isDragging) return;
    element.style.left = (e.clientX - offsetX) + 'px';
    element.style.top = (e.clientY - offsetY) + 'px';
    element.style.right = 'auto';
    element.style.bottom = 'auto';
  };
  
  const onMouseUp = () => {
    isDragging = false;
    element.style.transition = '';
  };
  
  handle.addEventListener('mousedown', onMouseDown);
  document.addEventListener('mousemove', onMouseMove);
  document.addEventListener('mouseup', onMouseUp);
  
  // Return cleanup to prevent listener leak
  return () => {
    handle.removeEventListener('mousedown', onMouseDown);
    document.removeEventListener('mousemove', onMouseMove);
    document.removeEventListener('mouseup', onMouseUp);
  };
}

// --- Fullscreen ---

function exitFullscreen() {
  if (document.fullscreenElement) {
    document.exitFullscreen();
  } else if (document.body.classList.contains('vditor--fullscreen')) {
    // Click Vditor's fullscreen toolbar button to toggle off
    const btn = document.querySelector('.vditor-toolbar__item[data-type="fullscreen"]');
    if (btn) btn.click();
  }
}

document.addEventListener('fullscreenchange', () => {
  const btn = document.getElementById('exitFullscreen');
  if (btn) {
    btn.style.display = document.fullscreenElement ? 'inline-flex' : 'none';
  }
});

document.addEventListener('DOMContentLoaded', () => {
  // Also track Vditor's CSS fullscreen (adds .vditor--fullscreen to body)
  new MutationObserver(() => {
    const btn = document.getElementById('exitFullscreen');
    if (btn) {
      const isVditorFS = document.body.classList.contains('vditor--fullscreen');
      btn.style.display = (document.fullscreenElement || isVditorFS) ? 'inline-flex' : 'none';
    }
  }).observe(document.body, { attributes: true, attributeFilter: ['class'] });
});

// --- Settings Panel ---

function openSettingsPanel() {
  const overlay = document.getElementById('settingsOverlay');
  if (!overlay) return;
  // Sync UI with current config
  const themeSelect = document.getElementById('settingTheme');
  if (themeSelect) themeSelect.value = currentTheme;

  const autoSaveInput = document.getElementById('settingAutoSave');
  if (autoSaveInput) autoSaveInput.value = CONFIG.autoSaveInterval;

  const largeFileInput = document.getElementById('settingLargeFile');
  if (largeFileInput) largeFileInput.value = CONFIG.largeFileThreshold;

  const pollInput = document.getElementById('settingPollInterval');
  if (pollInput) pollInput.value = CONFIG.pollInterval;

  const maxRecentInput = document.getElementById('settingMaxRecent');
  if (maxRecentInput) maxRecentInput.value = CONFIG.maxRecentFiles;

  const searchTTLInput = document.getElementById('settingSearchTTL');
  if (searchTTLInput) searchTTLInput.value = CONFIG.searchIndexTTL;

  const bgStrengthInput = document.getElementById('settingBgStrength');
  if (bgStrengthInput) bgStrengthInput.value = CONFIG.editorBgStrength;
  const bgStrengthValue = document.getElementById('settingBgStrengthValue');
  if (bgStrengthValue) bgStrengthValue.textContent = CONFIG.editorBgStrength + '%';

  updateSettingsToggle('settingLineNumbers', CONFIG.lineNumbers);
  updateSettingsToggle('settingSpellcheck', CONFIG.spellcheck);

  const bgColorInput = document.getElementById('settingBgColor');
  if (bgColorInput) {
    const existing = loadEditorBackground();
    bgColorInput.value = (existing?.color && /^#[0-9a-fA-F]{6}$/.test(existing.color)) ? existing.color : '#ffffff';
  }

  // Sync AI fields
  const aiProvider = document.getElementById('settingAiProvider');
  if (aiProvider) aiProvider.value = CONFIG.aiProvider || '';
  const aiEndpoint = document.getElementById('settingAiEndpoint');
  if (aiEndpoint) aiEndpoint.value = CONFIG.aiEndpoint || '';
  const aiApiKey = document.getElementById('settingAiApiKey');
  if (aiApiKey) aiApiKey.value = CONFIG.aiApiKey || '';
  const aiModel = document.getElementById('settingAiModel');
  if (aiModel) aiModel.value = CONFIG.aiModel || '';
  updateSettingsToggle('settingAiUseSelection', CONFIG.aiUseSelection);
  updateSettingsToggle('settingAiUseNote', CONFIG.aiUseNote);
  const aiSystemPrompt = document.getElementById('settingAiSystemPrompt');
  if (aiSystemPrompt) aiSystemPrompt.value = CONFIG.aiSystemPrompt || '';

  renderShortcutList();
  renderAITemplateSettings();

  overlay.classList.add('open');
}

function closeSettingsPanel() {
  const overlay = document.getElementById('settingsOverlay');
  if (overlay) overlay.classList.remove('open');
}

function switchSettingsSection(section) {
  // Animate nav items
  document.querySelectorAll('.settings-nav-item').forEach(el => {
    const isActive = el.dataset.section === section;
    el.classList.toggle('active', isActive);
  });
  // Switch sections with slide animation
  document.querySelectorAll('.settings-section').forEach(el => {
    const shouldShow = el.id === 'settings-' + section;
    if (shouldShow && !el.classList.contains('active')) {
      el.classList.add('active');
      // Reset stagger animations by forcing reflow on children
      requestAnimationFrame(() => {
        el.querySelectorAll('.settings-group-title, .settings-row').forEach((child, i) => {
          child.style.animation = 'none';
          child.offsetHeight; // reflow
          child.style.animation = '';
        });
      });
    } else if (!shouldShow) {
      el.classList.remove('active');
    }
  });
}

function animateValueChange(element) {
  if (!element) return;
  element.classList.remove('settings-value-bounce');
  void element.offsetWidth;
  element.classList.add('settings-value-bounce');
  setTimeout(() => element.classList.remove('settings-value-bounce'), 400);
}

function flashSettingRow(rowElement) {
  if (!rowElement) return;
  rowElement.classList.remove('saved-flash');
  void rowElement.offsetWidth;
  rowElement.classList.add('saved-flash');
  setTimeout(() => rowElement.classList.remove('saved-flash'), 500);
}

function updateSettingsToggle(id, on) {
  const el = document.getElementById(id);
  if (el) el.classList.toggle('on', on);
}

function onSettingThemeChange(value) {
  setTheme(value);
  saveSettings();
  const row = document.getElementById('settingTheme')?.closest('.settings-row');
  flashSettingRow(row);
}

function onSettingAutoSaveChange(value) {
  const num = parseInt(value, 10) || 0;
  CONFIG.autoSaveInterval = num;
  saveSettings();
  restartAutoSave();
  const row = document.getElementById('settingAutoSave')?.closest('.settings-row');
  flashSettingRow(row);
}

function onSettingLargeFileChange(value) {
  CONFIG.largeFileThreshold = parseInt(value, 10) || 50;
  saveSettings();
  const row = document.getElementById('settingLargeFile')?.closest('.settings-row');
  flashSettingRow(row);
}

function onSettingPollIntervalChange(value) {
  CONFIG.pollInterval = parseInt(value, 10) || 3;
  saveSettings();
  restartWatchingVault();
  const row = document.getElementById('settingPollInterval')?.closest('.settings-row');
  flashSettingRow(row);
}

function onSettingMaxRecentChange(value) {
  CONFIG.maxRecentFiles = parseInt(value, 10) || 15;
  saveSettings();
  const row = document.getElementById('settingMaxRecent')?.closest('.settings-row');
  flashSettingRow(row);
}

function onSettingSearchTTLChange(value) {
  CONFIG.searchIndexTTL = parseInt(value, 10) || 60;
  saveSettings();
  const row = document.getElementById('settingSearchTTL')?.closest('.settings-row');
  flashSettingRow(row);
}

function onSettingBgStrengthChange(value) {
  CONFIG.editorBgStrength = parseInt(value, 10) || 30;
  const label = document.getElementById('settingBgStrengthValue');
  if (label) {
    label.textContent = CONFIG.editorBgStrength + '%';
    animateValueChange(label);
  }
  applyEditorBackgroundStrength(CONFIG.editorBgStrength);
  saveSettings();
}

function onSettingBgColorChange(value) {
  const existing = loadEditorBackground() || {};
  const next = { ...existing, color: value };
  saveEditorBackground(next);
  applyEditorBackground(next);
  CONFIG.editorBgColor = value;
  saveSettings();
  const row = document.getElementById('settingBgColor')?.closest('.settings-row');
  flashSettingRow(row);
}

function onSettingToggle(el, key) {
  const on = !el.classList.contains('on');
  el.classList.toggle('on', on);
  CONFIG[key] = on;
  saveSettings();
  flashSettingRow(el.closest('.settings-row'));
  if (key === 'lineNumbers') {
    flashStatus('行号设置将在重启后生效');
  }
  if (key === 'spellcheck') {
    const editor = document.getElementById('vditor');
    if (editor) {
      const inputs = editor.querySelectorAll('textarea, input');
      inputs.forEach(inp => inp.setAttribute('spellcheck', on ? 'true' : 'false'));
    }
  }
}

function onSettingAiProviderChange(value) {
  CONFIG.aiProvider = value;
  // Update endpoint placeholder based on provider
  const p = apiProviders[value];
  const endpointInput = document.getElementById('settingAiEndpoint');
  if (p && endpointInput && (!endpointInput.value || endpointInput.value === p.url)) {
    endpointInput.value = p.url || '';
    CONFIG.aiEndpoint = p.url || '';
  }
  // Update model based on provider
  const modelInput = document.getElementById('settingAiModel');
  if (p && modelInput) {
    modelInput.value = p.model || '';
    CONFIG.aiModel = p.model || '';
  }
  syncAiLegacyFields();
  saveSettings();
  flashSettingRow(document.getElementById('settingAiProvider')?.closest('.settings-row'));
}

function onSettingAiChange() {
  CONFIG.aiEndpoint = document.getElementById('settingAiEndpoint')?.value || '';
  CONFIG.aiApiKey = document.getElementById('settingAiApiKey')?.value || '';
  CONFIG.aiModel = document.getElementById('settingAiModel')?.value || '';
  CONFIG.aiSystemPrompt = document.getElementById('settingAiSystemPrompt')?.value || '';
  syncAiLegacyFields();
  saveSettings();
}

function onSettingAiToggle(el, key) {
  const on = !el.classList.contains('on');
  el.classList.toggle('on', on);
  CONFIG['ai' + key.charAt(0).toUpperCase() + key.slice(1)] = on;
  syncAiLegacyFields();
  saveSettings();
  flashSettingRow(el.closest('.settings-row'));
}

function syncAiLegacyFields() {
  const provider = document.getElementById('aiProvider');
  if (provider) provider.value = CONFIG.aiProvider || '';
  const endpoint = document.getElementById('aiEndpoint');
  if (endpoint) endpoint.value = CONFIG.aiEndpoint || '';
  const apiKey = document.getElementById('aiApiKey');
  if (apiKey) apiKey.value = CONFIG.aiApiKey || '';
  const model = document.getElementById('aiModel');
  if (model) model.value = CONFIG.aiModel || '';
  const useSel = document.getElementById('aiUseSelection');
  if (useSel) useSel.checked = CONFIG.aiUseSelection;
  const useNote = document.getElementById('aiUseNote');
  if (useNote) useNote.checked = CONFIG.aiUseNote;
  const systemPrompt = document.getElementById('aiSystemPrompt');
  if (systemPrompt) systemPrompt.value = CONFIG.aiSystemPrompt || '';
  updateAIStatus(CONFIG.aiProvider ? 'ok' : 'idle');
}

function restartAutoSave() {
  if (autoSaveTimer) { clearInterval(autoSaveTimer); autoSaveTimer = null; }
  if (CONFIG.autoSaveInterval > 0) {
    autoSaveTimer = setInterval(() => {
      const tab = tabs.get(activeTabId);
      if (tab && tab.modified && tab.filePath && !tab.filePath.startsWith('untitled')) {
        saveFile();
      }
    }, CONFIG.autoSaveInterval * 1000);
  }
}

function restartWatchingVault() {
  if (currentFolder) {
    startWatchingVault();
  }
}

function renderShortcutList() {
  const shortcuts = {
    files: [
      ['新建笔记', 'Ctrl+N'],
      ['打开文件', 'Ctrl+O'],
      ['打开文件夹', 'Ctrl+Shift+O'],
      ['保存', 'Ctrl+S'],
      ['另存为', 'Ctrl+Shift+S'],
      ['关闭标签', 'Ctrl+W'],
    ],
    edit: [
      ['撤销', 'Ctrl+Z'],
      ['重做', 'Ctrl+Shift+Z'],
      ['查找', 'Ctrl+F'],
      ['替换', 'Ctrl+H'],
      ['全选', 'Ctrl+A'],
    ],
    nav: [
      ['命令面板', 'Ctrl+P'],
      ['全局搜索', 'Ctrl+Shift+F'],
      ['转到标题', 'Ctrl+Shift+G'],
      ['切换侧边栏', 'Ctrl+B'],
    ],
  };

  function render(list, data) {
    if (!list) return;
    list.innerHTML = data.map(([name, key]) =>
      `<div class="settings-shortcut-item"><span>${escapeHtml(name)}</span><span>${escapeHtml(key)}</span></div>`
    ).join('');
  }

  render(document.getElementById('shortcutListFiles'), shortcuts.files);
  render(document.getElementById('shortcutListEdit'), shortcuts.edit);
  render(document.getElementById('shortcutListNav'), shortcuts.nav);
}

// Override existing functions to respect CONFIG
const _originalApplyEditorBackgroundStrength = applyEditorBackgroundStrength;
applyEditorBackgroundStrength = function(strength) {
  if (strength === undefined) strength = CONFIG.editorBgStrength;
  _originalApplyEditorBackgroundStrength(strength);
};
