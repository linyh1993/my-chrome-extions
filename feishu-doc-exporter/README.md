# 飞书文档导出助手 (Feishu Doc Exporter)

Chrome Manifest V3 扩展，用于将浏览器中已打开的飞书 / Lark 云文档与知识库页面（`*.feishu.cn` / `*.larkoffice.com` / `*.larksuite.com`）一键导出为 **Markdown + 本地图片 ZIP**、**单文件 Base64 内嵌图 Markdown**、**纯 Markdown** 或 **原始结构 JSON**。

## 核心能力

- **双引擎无损提取**：
  - **主引擎（PageMain 模型引擎）**：通过 MV3 `MAIN` world 桥接直接读取飞书运行时块树（`window.PageMain.blockManager.rootBlockModel`），完整保留标题层级（含折叠标题子内容）、粗体/斜体/删除线/行内代码/公式/超链接/文档提及、有序/无序/待办嵌套列表、代码块（含语言标识）、引用块、高亮块（Callout）、分栏（Grid）、同步块（Synced Block）、表格（GFM）与附件/嵌入链接。
  - **兜底引擎（虚拟滚动 DOM 引擎）**：遇到旧版或无 `PageMain` 的页面时，滚动遍历并按块 ID 去重采集，防止虚拟列表卸载丢失内容。
- **长文档自动滚动水合**：自动检测懒加载 `pending` 块并分步滚动触发加载，导出完成后恢复原阅读位置。
- **图片与画板永久本地化**：
  - 飞书图片签名 URL 通常约 24 小时过期；本扩展会优先拉取高清原图（`imageManager.fetch` + Service Worker 鉴权拉取 + 页面 `blob:` 直读），自动打包到 `assets/` 目录并重写 Markdown 相对路径。
  - 支持尝试捕获飞书画板（Whiteboard / SVG / Canvas）为本地图片。
- **零外部依赖纯 JS ZIP 打包**：内置标准 PKZIP（Store + CRC-32 + UTF-8 文件名标志 `0x0800`），完美支持中文文件名，Windows / macOS 直接解压不乱码。
- **已打开页面免刷新可用**：加载扩展后直接点击工具栏图标，可按需动态注入到已经打开的飞书标签页。

## 本地安装与使用

1. 打开 Chrome 地址栏进入 `chrome://extensions`。
2. 开启右上角 **开发者模式**。
3. 点击 **加载已解压的扩展程序**，选择目录：`D:\my-chrome-extions\feishu-doc-exporter`。
4. 切换到已打开的飞书文档 / Wiki 标签页：
   - 点击浏览器右上角扩展图标，选择 **📦 导出 ZIP（Markdown + 本地图片）**；
   - 或直接点击页面右下角的 **导出 MD** 悬浮按钮。

## 目录结构

```text
feishu-doc-exporter/
├── manifest.json                  # Manifest V3 配置（含 MAIN world 桥接声明）
├── background/
│   └── service-worker.js          # 跨域鉴权图片拉取与设置持久化
├── content/
│   ├── page-bridge.js             # MAIN world 飞书运行时模型与滚动水合器
│   ├── content.js                 # 隔离世界编排、媒体下载、ZIP/MD 生成与浮钮 UI
│   └── floating-ui.css            # 作用域化浮钮与进度提示样式
├── shared/
│   ├── markdown-converter.js      # 块树 -> Markdown 转换器（浏览器 & Node 通用）
│   └── zip-builder.js             # 纯 JS PKZIP 生成器（支持 UTF-8 文件名）
├── popup/
│   ├── popup.html
│   ├── popup.css
│   └── popup.js
├── icons/
│   ├── icon16.png
│   ├── icon48.png
│   └── icon128.png
└── tests/
    ├── converter.test.js
    └── zip-builder.test.js
```

## 运行测试

```bash
npm test
```
