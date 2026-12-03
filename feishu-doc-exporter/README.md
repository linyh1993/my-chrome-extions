# 飞书文档导出助手 (Feishu Doc Exporter)

Chrome Manifest V3 扩展，用于将飞书 / Lark 云文档与知识库页面（`*.feishu.cn` / `*.larkoffice.com` / `*.larksuite.com`）导出为 **Markdown + 本地 `assets/` 图片**，同时支持**手动一键直存**与**本地 Agent 无人值守自主调度导出**。

## 核心能力

- **本地 Agent 自主驱动（v1.2.0）**：
  - **方案 A · `omni-relay-server` 任务队列与直存落盘**：后台 Service Worker 定时轮询 `http://127.0.0.1:9090/api/v1/feishu/jobs/claim`，自动复用或后台打开飞书文档 Tab、滚动加载全部内容、下载全部图片并回传给 `D:\omni-relay-server` 直接写入指定本地目录（默认 `D:\feishu-doc\exports`）。支持 `wait_seconds` 同步等待，本地 Agent 一条 HTTP 请求即可拿到落盘路径。
  - **方案 B · 页面级编程接口 `window.__feishuExporter`**：在飞书页面 `MAIN` world 暴露只读异步接口（`inspect()` / `extract({ autoScroll })` / `fetchMedia(url)`），供 OpenCLI / Playwright / CDP 直接调用。
- **三层免解压直存策略（零手动解压）**：
  1. **本地中继直存**（`omni-relay-server` 在线时优先）：零浏览器权限弹窗，直接写入 `D:\feishu-doc\exports\<文档名>\`。
  2. **自定义本地目录**（File System Access API + IndexedDB）：无后端时也可直接写入任意本地目录。
  3. **Chrome 下载默认子目录**（`chrome.downloads` + `saveAs: false`）：零弹窗保存到 `<下载目录>/feishu-exports/<文档名>/`。
- **双引擎无损提取**：主引擎读取 `window.PageMain.blockManager.rootBlockModel`，兜底引擎滚动收集虚拟列表 DOM；完整支持标题/折叠标题/富文本 `ops`/公式/文档提及/嵌套列表/待办/代码块/引用/Callout/多栏/同步块/表格/图片/画板。

## 本地 Agent 调用接口（统一 `extension_bus` 控制面）

前提：Chrome 已登录飞书账号、已加载本扩展，且 `D:\omni-relay-server` 运行在 `127.0.0.1:9090`。

### 1. 黑盒 CLI 一条命令同步导出并落盘

```powershell
# 查看在线扩展与 WS 状态
node D:\omni-relay-server\bin\ext-bus.mjs list

# 使用预设同步导出并等待落盘（默认 D:\feishu-doc\exports）
node D:\omni-relay-server\bin\ext-bus.mjs run --preset feishu_export_default --param url=https://my.feishu.cn/wiki/EPlHwX8U6iU0oUkj72Ac1h9Snwh --wait 120 --json
```

### 2. HTTP / WebSocket 统一端点（`/api/v1/extensions`）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `WS` | `/api/v1/extensions/ws` | IoT 全双工控制通道（心跳 + 指令实时下发 + `auto_report` 配置下发） |
| `GET` | `/api/v1/extensions` | 发现所有在线扩展、传输通道、设备配置与支持指令 |
| `GET` / `PUT` | `/api/v1/extensions/{id}/config` | 读取/单向下发设备配置（含 `auto_report` 自主上报开关） |
| `POST` | `/api/v1/extensions/commands` | 派发预设或指令（`wait_seconds > 0` 同步等待结果与落盘） |
| `POST` | `/api/v1/extensions/artifacts` | 任意扩展通用文件/图片本地落盘接口 |

### 3. OpenCLI / CDP 页面直调接口

在已打开的飞书文档页执行：

```js
const info = await window.__feishuExporter.inspect();
const doc = await window.__feishuExporter.extract({ autoScroll: true });
```

## 本地安装与测试

1. 打开 `chrome://extensions` → 开启开发者模式 → 加载或刷新 `D:\my-chrome-extions\feishu-doc-exporter`。
2. 运行单元测试：

```bash
npm test
```
