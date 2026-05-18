const { app, BrowserWindow, dialog, ipcMain, Menu, screen, shell, webContents } = require('electron');
const path = require('path');
const fs = require('fs');
const mammoth = require('mammoth');

// GPU acceleration enabled — flags passed via command line in package.json start script

let mainWindow;
let currentFilePath = null;
const boundsPath = path.join(app.getPath('userData'), 'window-bounds.json');

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    show: false,
    backgroundColor: '#00000000',
    frame: false,
    icon: path.join(__dirname, 'icon.svg'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false,
      webSecurity: false,
      enableWebSQL: false,
      spellcheck: false
    }
  });

  // Restore saved window bounds
  try {
    const saved = JSON.parse(fs.readFileSync(boundsPath, 'utf-8'));
    if (saved && saved.width >= 400 && saved.height >= 300) {
      const display = screen.getDisplayMatching(saved);
      if (display) mainWindow.setBounds(saved);
    }
  } catch (_) {}

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  mainWindow.loadFile('index.html');

  // Block navigation to external URLs (prevents black screen)
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('file://')) {
      event.preventDefault();
      shell.openExternal(url);
    }
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      shell.openExternal(url);
    }

    return { action: 'deny' };
  });

  // Save all dirty tabs before closing
  let _closing = false;
  mainWindow.on('close', (e) => {
    if (_closing) return; // second attempt: force close
    e.preventDefault();
    _closing = true;
    mainWindow.webContents.send('save-all-before-close');
    // Safety timeout: force close after 5s even if renderer doesn't respond
    setTimeout(() => { if (_closing) mainWindow.destroy(); }, 5000);
  });

  ipcMain.on('all-tabs-saved', () => {
    if (_closing) mainWindow.destroy();
  });

  // set-titlebar-colors removed — frame: false has no native overlay

  const menu = Menu.buildFromTemplate([
    {
      label: '文件',
      submenu: [
        {
          label: '新建',
          accelerator: 'CmdOrCtrl+N',
          click: () => {
            mainWindow.webContents.send('new-file');
          }
        },
        {
          label: '打开',
          accelerator: 'CmdOrCtrl+O',
          click: async () => {
            const result = await dialog.showOpenDialog(mainWindow, {
              properties: ['openFile'],
              filters: [
                { name: 'Markdown', extensions: ['md', 'markdown'] },
                { name: 'All Files', extensions: ['*'] }
              ]
            });
            if (!result.canceled && result.filePaths.length > 0) {
              openFile(result.filePaths[0]);
            }
          }
        },
        {
          label: '打开文件夹',
          accelerator: 'CmdOrCtrl+Shift+O',
          click: async () => {
            const result = await dialog.showOpenDialog(mainWindow, {
              properties: ['openDirectory']
            });
            if (!result.canceled && result.filePaths.length > 0) {
              mainWindow.webContents.send('open-folder', result.filePaths[0]);
            }
          }
        },
        { type: 'separator' },
        {
          label: '保存',
          accelerator: 'CmdOrCtrl+S',
          click: () => {
            mainWindow.webContents.send('save-file');
          }
        },
        {
          label: '另存为',
          accelerator: 'CmdOrCtrl+Shift+S',
          click: () => {
            mainWindow.webContents.send('save-file-as');
          }
        },
        { type: 'separator' },
        {
          label: '导出PDF',
          accelerator: 'CmdOrCtrl+Shift+P',
          click: () => {
            // Export should be based on rendered Markdown content (renderer prepares HTML).
            mainWindow.webContents.send('export-pdf');
          }
        },
        {
          label: '导出 Word',
          accelerator: 'CmdOrCtrl+Shift+W',
          click: () => {
            mainWindow.webContents.send('export-word');
          }
        },
        { type: 'separator' },
        {
          label: '退出',
          accelerator: 'CmdOrCtrl+Q',
          click: () => {
            app.quit();
          }
        }
      ]
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' },
        { type: 'separator' },
        {
          label: '查找',
          accelerator: 'CmdOrCtrl+F',
          click: () => {
            mainWindow.webContents.send('show-find');
          }
        },
        {
          label: '替换',
          accelerator: 'CmdOrCtrl+H',
          click: () => {
            mainWindow.webContents.send('show-replace');
          }
        }
      ]
    },
    {
      label: '视图',
      submenu: [
        {
          label: '切换主题',
          accelerator: 'CmdOrCtrl+Shift+T',
          click: () => {
            mainWindow.webContents.send('toggle-theme');
          }
        },
        { type: 'separator' },
        {
          label: '侧边栏',
          accelerator: 'CmdOrCtrl+B',
          click: () => {
            mainWindow.webContents.send('toggle-sidebar');
          }
        },
        { type: 'separator' },
        { type: 'separator' },
        {
          label: '开发者工具',
          accelerator: 'F12',
          click: () => {
            mainWindow.webContents.toggleDevTools();
          }
        }
      ]
    },
    {
      label: '设置',
      submenu: [
        {
          label: '选择笔记库位置...',
          click: async () => {
            const result = await dialog.showOpenDialog(mainWindow, {
              properties: ['openDirectory', 'createDirectory'],
              title: '选择笔记库位置'
            });
            if (!result.canceled && result.filePaths.length > 0) {
              vaultPath = result.filePaths[0];
              mainWindow.webContents.send('vault-changed', vaultPath);
            }
          }
        },
        { type: 'separator' },
        {
          label: '导入 Word...',
          click: async () => {
            const result = await dialog.showOpenDialog(mainWindow, {
              filters: [{ name: 'Word Document', extensions: ['docx'] }],
              title: '选择 Word 文档'
            });
            if (!result.canceled && result.filePaths.length > 0) {
              try {
                const buf = fs.readFileSync(result.filePaths[0]);
                const md = await mammoth.convertToMarkdown({ buffer: buf });
                mainWindow.webContents.send('import-word', md.value, result.filePaths[0]);
              } catch (err) {
                dialog.showErrorBox('导入失败', err.message);
              }
            }
          }
        },
        {
          label: '导入 PDF...',
          click: async () => {
            mainWindow.webContents.send('open-pdf-viewer');
          }
        }
      ]
    }
  ]);

  Menu.setApplicationMenu(menu);
}

function openFile(filePath) {
  try {
    const content = fs.readFileSync(filePath, 'utf-8');
    currentFilePath = filePath;
    mainWindow.webContents.send('file-opened', content, filePath);
    mainWindow.setTitle(`Vditor Editor - ${path.basename(filePath)}`);
  } catch (err) {
    dialog.showErrorBox('打开失败', err.message);
  }
}

// --- Link Handling ---
ipcMain.handle('open-external', async (event, url) => {
  try { await shell.openExternal(url); return true; }
  catch (err) { return false; }
});

// --- Editor Context Menu (AI) ---
ipcMain.handle('editor-context-menu', async (event, payload) => {
  const selection = String(payload?.selection || '').trim();
  if (!selection) return;

  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return;

  const menu = Menu.buildFromTemplate([
    {
      label: 'AI: 总结选中内容',
      click: () => event.sender.send('ai-from-selection', { action: 'summarize', selection })
    },
    {
      label: 'AI: 改写选中内容',
      click: () => event.sender.send('ai-from-selection', { action: 'rewrite', selection })
    },
    {
      label: 'AI: 翻译为中文',
      click: () => event.sender.send('ai-from-selection', { action: 'translate_zh', selection })
    },
    {
      label: 'AI: 提炼要点',
      click: () => event.sender.send('ai-from-selection', { action: 'keypoints', selection })
    }
  ]);

  menu.popup({ window: win });
});

// --- Word Export ---
ipcMain.handle('export-docx', async (event, html) => {
  const htmlDocx = require('html-docx-js');
  try {
    const result = await dialog.showSaveDialog(mainWindow, {
      defaultPath: currentFilePath ? currentFilePath.replace('.md', '.docx') : 'document.docx',
      filters: [{ name: 'Word Document', extensions: ['docx'] }]
    });
    if (result.canceled || !result.filePath) return null;
    const blob = htmlDocx.asBlob(html);
    // html-docx-js returns a Buffer in Node, and a Blob in browsers.
    let buffer;
    if (Buffer.isBuffer(blob)) {
      buffer = blob;
    } else if (blob && typeof blob.arrayBuffer === 'function') {
      buffer = Buffer.from(await blob.arrayBuffer());
    } else if (blob instanceof Uint8Array) {
      buffer = Buffer.from(blob);
    } else {
      buffer = Buffer.from(blob);
    }
    fs.writeFileSync(result.filePath, buffer);
    shell.showItemInFolder(result.filePath);
    return result.filePath;
  } catch (err) {
    dialog.showErrorBox('导出 Word 失败', err.message);
    return null;
  }
});

// --- PDF Export (Rendered HTML) ---
ipcMain.handle('export-pdf', async (event, html) => {
  let win;
  try {
    const result = await dialog.showSaveDialog(mainWindow, {
      defaultPath: currentFilePath ? currentFilePath.replace(/\.(md|markdown)$/i, '.pdf') : 'document.pdf',
      filters: [{ name: 'PDF', extensions: ['pdf'] }]
    });
    if (result.canceled || !result.filePath) return null;

    win = new BrowserWindow({
      show: false,
      webPreferences: {
        // Keep it isolated: we only need to render static HTML.
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false
      }
    });

    const payload = Buffer.from(String(html || ''), 'utf8').toString('base64');
    await win.loadURL(`data:text/html;charset=utf-8;base64,${payload}`);

    const pdfData = await win.webContents.printToPDF({
      printBackground: true,
      pageSize: 'A4',
      marginsType: 1
    });
    fs.writeFileSync(result.filePath, pdfData);
    shell.showItemInFolder(result.filePath);
    return result.filePath;
  } catch (err) {
    dialog.showErrorBox('导出 PDF 失败', err.message);
    return null;
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
  }
});

// --- File Association / Open .md directly ---

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) { app.quit(); }

app.on('second-instance', (event, commandLine) => {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
  const mdFile = commandLine.find(arg => /\.(md|markdown)$/i.test(arg) && fs.existsSync(arg));
  if (mdFile) openFile(mdFile);
});

app.on('open-file', (event, filePath) => {
  event.preventDefault();
  if (mainWindow && /\.(md|markdown)$/i.test(filePath)) openFile(filePath);
});

let _pendingOpenFile = null;

app.whenReady().then(() => {
  try { app.setPath('cache', path.join(app.getPath('userData'), 'cache')); } catch (e) {}
  createWindow();
  // Store file path for renderer to pick up when ready
  const mdFile = process.argv.find(arg => arg !== process.execPath && /\.(md|markdown)$/i.test(arg) && fs.existsSync(arg));
  if (mdFile) _pendingOpenFile = mdFile;
});

// Renderer asks when ready → main delivers pending file
ipcMain.handle('get-pending-file', async () => {
  if (!_pendingOpenFile) return null;
  const content = fs.readFileSync(_pendingOpenFile, 'utf-8');
  const filePath = _pendingOpenFile;
  _pendingOpenFile = null;
  return { content, filePath };
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') { app.quit(); }
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) { createWindow(); }
});

ipcMain.handle('save-file-dialog', async (event, content) => {
  const result = await dialog.showSaveDialog(mainWindow, {
    defaultPath: vaultPath || undefined,
    filters: [
      { name: 'Markdown', extensions: ['md'] },
      { name: 'All Files', extensions: ['*'] }
    ]
  });
  if (!result.canceled && result.filePath) {
    fs.writeFileSync(result.filePath, content, 'utf-8');
    currentFilePath = result.filePath;
    mainWindow.setTitle(`Vditor Editor - ${path.basename(currentFilePath)}`);
    return result.filePath;
  }
  return null;
});

ipcMain.handle('save-current-file', async (event, filePath, content) => {
  try {
    fs.writeFileSync(filePath, content, 'utf-8');
    currentFilePath = filePath;
    return filePath;
  } catch (err) {
    console.error('Save error:', err);
    return null;
  }
});

ipcMain.handle('get-current-file-path', () => {
  return currentFilePath;
});

ipcMain.handle('set-current-file-path', (event, filePath) => {
  currentFilePath = filePath;
  mainWindow.setTitle(`Vditor Editor - ${path.basename(filePath)}`);
  return currentFilePath;
});

ipcMain.handle('read-directory', async (event, dirPath) => {
  try {
    const items = fs.readdirSync(dirPath, { withFileTypes: true });
    return items.map(item => ({
      name: item.name,
      isDirectory: item.isDirectory(),
      path: path.join(dirPath, item.name)
    })).filter(item => !item.name.startsWith('.'));
  } catch (err) {
    return [];
  }
});

ipcMain.handle('read-file', async (event, filePath) => {
  try {
    return fs.readFileSync(filePath, 'utf-8');
  } catch (err) {
    return null;
  }
});

ipcMain.handle('read-file-binary', async (event, filePath) => {
  try {
    return fs.readFileSync(filePath);
  } catch (err) {
    return null;
  }
});

ipcMain.handle('batch-read-files', async (event, filePaths) => {
  const results = [];
  for (const fp of filePaths) {
    try {
      const content = fs.readFileSync(fp, 'utf-8');
      const stat = fs.statSync(fp);
      results.push({ path: fp, content, mtime: stat.mtimeMs, size: stat.size });
    } catch (err) {
      results.push(null);
    }
  }
  return results;
});

ipcMain.handle('save-image', async (event, imageData, fileName) => {
  const imagesDir = path.join(currentFilePath ? path.dirname(currentFilePath) : app.getPath('documents'), 'images');
  if (!fs.existsSync(imagesDir)) {
    fs.mkdirSync(imagesDir, { recursive: true });
  }
  const filePath = path.join(imagesDir, fileName);
  fs.writeFileSync(filePath, Buffer.from(imageData, 'base64'));
  return filePath;
});

// Word import
ipcMain.handle('import-word-dialog', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    filters: [{ name: 'Word Document', extensions: ['docx'] }],
    title: '选择 Word 文档'
  });
  if (!result.canceled && result.filePaths.length > 0) {
    try {
      const buf = fs.readFileSync(result.filePaths[0]);
      const md = await mammoth.convertToMarkdown({ buffer: buf });
      return { success: true, content: md.value, path: result.filePaths[0] };
    } catch (err) {
      return { success: false, error: err.message };
    }
  }
  return null;
});

// Vault (Storage Location)
let vaultPath = null;

ipcMain.handle('select-vault', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory', 'createDirectory'],
    title: '选择笔记库位置'
  });
  if (!result.canceled && result.filePaths.length > 0) {
    vaultPath = result.filePaths[0];
    return vaultPath;
  }
  return null;
});

ipcMain.handle('get-vault', () => {
  return vaultPath;
});

ipcMain.handle('set-vault', (event, p) => {
  vaultPath = p;
  return vaultPath;
});

// File move / rename
ipcMain.handle('move-file', async (event, srcPath, destPath) => {
  try {
    await fs.promises.rename(srcPath, destPath);
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// Create new file with conflict avoidance
ipcMain.handle('create-file', async (event, dirPath, name) => {
  try {
    let finalName = name;
    if (!/\.[\w]+$/.test(finalName)) finalName += '.md';
    let target = path.join(dirPath, finalName);
    let counter = 1;
    const ext = path.extname(finalName);
    const base = finalName.slice(0, finalName.length - ext.length);
    while (fs.existsSync(target)) {
      target = path.join(dirPath, `${base} (${counter})${ext}`);
      counter++;
    }
    fs.writeFileSync(target, '', 'utf-8');
    return { success: true, path: target };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// Create new folder
ipcMain.handle('create-folder', async (event, dirPath, name) => {
  try {
    let target = path.join(dirPath, name);
    let counter = 1;
    while (fs.existsSync(target)) {
      target = path.join(dirPath, `${name} (${counter})`);
      counter++;
    }
    fs.mkdirSync(target, { recursive: true });
    return { success: true, path: target };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// Rename (within same directory)
ipcMain.handle('rename-file', async (event, srcPath, newName) => {
  try {
    const dir = path.dirname(srcPath);
    let finalName = newName;
    // Preserve extension if user typed bare name for a file
    if (fs.statSync(srcPath).isFile()) {
      const oldExt = path.extname(srcPath);
      if (oldExt && !/\.[\w]+$/.test(finalName)) finalName += oldExt;
    }
    const destPath = path.join(dir, finalName);
    if (destPath === srcPath) return { success: true, path: srcPath };
    if (fs.existsSync(destPath)) {
      return { success: false, error: '目标名称已存在' };
    }
    await fs.promises.rename(srcPath, destPath);
    return { success: true, path: destPath };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// Delete (move to trash for safety)
ipcMain.handle('delete-file', async (event, targetPath) => {
  try {
    await shell.trashItem(targetPath);
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// Window controls (traffic lights)
ipcMain.handle('window-minimize', () => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.minimize();
});
ipcMain.handle('window-maximize', () => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  }
});
ipcMain.handle('window-close', () => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
});
ipcMain.handle('window-toggle-maximize', () => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  }
});
ipcMain.handle('window-toggle-fullscreen', () => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setFullScreen(!mainWindow.isFullScreen());
  }
});

// Frameless window resize
let resizeState = null;
ipcMain.handle('resize-start', (event, edge) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isMaximized() || win.isFullScreen()) return;
  const startBounds = win.getBounds();
  const startCursor = screen.getCursorScreenPoint();
  const MIN_W = 400, MIN_H = 300;
  resizeState = { win, edge, startBounds, startCursor };
  resizeState.interval = setInterval(() => {
    if (!resizeState) return;
    const cur = screen.getCursorScreenPoint();
    const dx = cur.x - resizeState.startCursor.x;
    const dy = cur.y - resizeState.startCursor.y;
    let { x, y, width, height } = resizeState.startBounds;
    const e = resizeState.edge;
    if (e.includes('e')) width = Math.max(MIN_W, resizeState.startBounds.width + dx);
    if (e.includes('w')) { width = Math.max(MIN_W, resizeState.startBounds.width - dx); x = resizeState.startBounds.x + (resizeState.startBounds.width - width); }
    if (e.includes('s')) height = Math.max(MIN_H, resizeState.startBounds.height + dy);
    if (e.includes('n')) { height = Math.max(MIN_H, resizeState.startBounds.height - dy); y = resizeState.startBounds.y + (resizeState.startBounds.height - height); }
    win.setBounds({ x, y, width, height });
  }, 16);
});
ipcMain.handle('resize-end', () => {
  if (resizeState) { clearInterval(resizeState.interval); resizeState = null; }
});

// Save bounds on quit
app.on('before-quit', () => {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isMaximized() && !mainWindow.isFullScreen()) {
    try { fs.writeFileSync(boundsPath, JSON.stringify(mainWindow.getBounds())); } catch (_) {}
  }
});

// Reveal in Explorer / Finder
ipcMain.handle('reveal-in-folder', async (event, targetPath) => {
  try {
    shell.showItemInFolder(targetPath);
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// PDF Reading
ipcMain.handle('open-pdf', async (event, filePath) => {
  const pdfWin = new BrowserWindow({
    width: 900,
    height: 700,
    title: path.basename(filePath),
    webPreferences: {
      plugins: true
    }
  });
  pdfWin.loadURL('file:///' + filePath.replace(/\\/g, '/'));
});
