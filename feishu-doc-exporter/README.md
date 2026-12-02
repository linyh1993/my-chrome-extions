# 飞书文档导出助手 (Feishu Doc Exporter)

Chrome Manifest V3 扩展，用于将浏览器中已打开的飞书 / Lark 云文档与知识库页面（`*.feishu.cn` / `*.larkoffice.com` / `*.larksuite.com`）一键导出为 **免解压本地目录（Markdown + `assets/` 图片直存）**、**ZIP 包**、**单文件 Base64 内嵌图 Markdown**、**剪贴板** 或 **原始结构 JSON**。

## 核心能力

- **默认导出目录 · 免弹窗免手动解压（v1.1.0）**：
  - **自定义任意本地目录（推荐）**：在「⚙️ 设置目录」中绑定一次本地目录（例如 `D:\feishu-doc\exports`），基于 File System Access API + IndexedDB 持久化目录句柄，之后点击 **📂 直接导出到目录（免解压）** 即可直接写入 `<目录>/<文档名>/<文档名>.md` 与 `assets/img-001.png`，无需打包 ZIP、无需手动解压。
  - **Chrome 下载默认子目录（备选零弹窗）**：未绑定本地目录时（或导出 ZIP / 单文件 MD 时），通过 `chrome.downloads`（`saveAs: false`）静默直出到 `<Chrome下载目录>/feishu-exports/<文档名>/`，不再反复弹出保存位置窗口。
- **双引擎无损提取**：
  - **主引擎（PageMain 模型引擎）**：通过 MV3 `MAIN` world 桥接直接读取飞书运行时块树（`window.PageMain.blockManager.rootBlockModel`），完整保留标题层级（含折叠标题子内容）、粗体/斜体/删除线/行内代码/公式/超链接/文档提及、有序/无序/待办嵌套列表、代码块（含语言标识）、引用块、高亮块（Callout）、分栏（Grid）、同步块（Synced Block）、表格（GFM）与附件/嵌入链接。
  - **兜底引擎（虚拟滚动 DOM 引擎）**：遇到旧版或无 `PageMain` 的页面时，滚动遍历并按块 ID 去重采集，防止虚拟列表卸载丢失内容。
- **长文档自动滚动水合**：自动检测懒加载 `pending` 块并分步滚动触发加载，导出完成后恢复原阅读位置。
- **图片与画板永久本地化**：
  - 优先拉取高清原图（`imageManager.fetch` + 扩展权限直拉 + 页面 `blob:` 直读），自动写入 `assets/` 并重写 Markdown 相对路径，避免飞书图片 24h 签名过期。
  - 支持捕获飞书画板（Whiteboard / SVG / Canvas）为本地图片。
- **已打开页面免刷新可用**：加载或重载扩展后直接点击工具栏图标，即可按需动态注入到已打开的飞书标签页。

## 本地安装与使用

1. 打开 Chrome 地址栏进入 `chrome://extensions`。
2. 开启右上角 **开发者模式**。
3. 点击 **加载已解压的扩展程序**，选择目录：`D:\my-chrome-extions\feishu-doc-exporter`（已加载则点卡片上的刷新按钮重载）。
4. 首次使用建议点右上角扩展图标 → 点 **⚙️ 设置目录** → 选择本地默认导出目录（如 `D:\feishu-doc\exports`）。
5. 切到已打开的飞书文档 / Wiki 页面，点扩展图标 → **📂 直接导出到目录（免解压 · 推荐）** 即可一键生成 `<文档名>/<文档名>.md` + `assets/`。

## 运行测试

```bash
npm test
```
