<div align="center">
  <img src="icon.png" alt="Vditor Editor" width="96" height="96">
  <h1>Vditor Editor</h1>
  <p>基于 Vditor 和 Electron 的桌面 Markdown 编辑器，支持笔记管理、AI 助手、多主题</p>
</div>

<p align="center">
  <img src="https://img.shields.io/badge/Electron-28.3-47848F?logo=electron" alt="Electron">
  <img src="https://img.shields.io/badge/Vditor-3.11-blueviolet" alt="Vditor">
  <img src="https://img.shields.io/badge/license-ISC-green" alt="License">
</p>

---

## 功能特性

### Markdown 编辑
- **三种编辑模式**：所见即所得 (WYSIWYG)、即时渲染 (IR)、分屏预览 (SV)
- **完整工具栏**：标题、列表、表格、代码块、公式 (KaTeX)、流程图、甘特图
- **代码高亮**：支持多种编程语言
- **自动保存图片**：拖拽/粘贴图片自动保存到笔记库

### 文件管理
- **笔记库**：以文件夹为单位管理 Markdown 笔记
- **多标签页**：同时编辑多篇笔记，修改提示
- **文件树**：展开/折叠/拖拽移动/右键菜单
- **全局搜索**：`Ctrl+Shift+F` 搜索所有笔记内容

### AI 助手
- **多 Provider 支持**：OpenAI、DeepSeek、智谱 GLM、通义千问、Moonshot、Gemini、Ollama 等
- **流式输出**：实时渲染 Markdown 结果
- **快捷功能**：提炼要点、翻译、修正错字、精简文字、OCR 识别
- **快速模板**：一键应用常用 AI 操作

### 导出
- **PDF 导出**
- **Word 导出 (docx)**
- **PDF 导入阅读**

### 个性化
- **5 套主题**：Light / Dark / Sepia / Nord / Rosé Pine
- **自定义编辑区背景**：纯色或图片 + 透明度调节

---

## 安装

### 下载预构建版本
从 [Releases 页面](https://github.com/will040124-ctrl/vditor-editor/releases) 下载最新版安装包。

### 从源码构建

```bash
# 克隆仓库
git clone https://github.com/will040124-ctrl/vditor-editor.git
cd vditor-editor

# 安装依赖
npm install

# 启动开发模式
npm start

# 构建 Windows 安装包
npm run build
```

---

## 快速入门

1. 启动应用后，**设置 → 选择笔记库位置** 或点击侧边栏文件夹图标
2. 选择一个存放 Markdown 笔记的文件夹
3. 在文件树中点击笔记开始编辑
4. 使用 `Ctrl+N` 新建笔记，`Ctrl+S` 保存

---

## 快捷键

| 操作 | 快捷键 |
|------|--------|
| 新建笔记 | `Ctrl+N` |
| 打开文件 | `Ctrl+O` |
| 保存 | `Ctrl+S` |
| 另存为 | `Ctrl+Shift+S` |
| 关闭标签 | `Ctrl+W` |
| 切换侧边栏 | `Ctrl+B` |
| 命令面板 | `Ctrl+P` |
| 全局搜索 | `Ctrl+Shift+F` |
| 导出 PDF | `Ctrl+Shift+P` |
| 导出 Word | `Ctrl+Shift+W` |
| 查找 | `Ctrl+F` |
| 替换 | `Ctrl+H` |

完整快捷键列表见 [USAGE.md](USAGE.md)。

---

## 项目结构

```
vditor-editor/
├── main.js           # Electron 主进程
├── renderer.js       # 渲染进程
├── preload.js        # 预加载脚本
├── index.html        # 主页面
├── package.json      # 项目配置
├── icon.png          # 应用图标
├── docs/             # 设计文档
└── example-notes/    # 示例笔记
```

---

## 技术栈

- **框架**: Electron 28
- **编辑器**: Vditor 3.11
- **公式渲染**: KaTeX
- **文档转换**: Mammoth, html-docx-js
- **构建**: electron-builder

---

## License

ISC License — 详见 [LICENSE](LICENSE) 文件。
