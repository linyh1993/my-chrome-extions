# AgentBus SDK — 统一 Chrome 扩展 IoT 双向控制面接入规范

本目录是 `D:\my-chrome-extions` 全系列扩展接入 `D:\omni-relay-server` 统一指令总线（`/api/v1/extensions`）的**唯一源码真相（Single Source of Truth）**。

## 4 条核心架构不变量

1. **控制面常在线，自主上报由服务端单向下发（IoT 设备影子）**：
   - 每个扩展启动即与 `ws://127.0.0.1:9090/api/v1/extensions/ws` 建立全双工 WebSocket + 心跳保活（`chrome.alarms` 休眠自愈）。
   - `auto_report`（是否主动上报数据/遥测）由服务端通过 `config.push` 单向下发。`auto_report = false` **只关闭插件自主上报，永不阻断服务端下发指令**。
2. **多 Chrome 账号 / 多实例天然隔离（`instance_id` + `label`）**：
   - 同一解压目录加载在多个不同 Chrome Profile（如个人账号、工作账号）时，尽管 `chrome.runtime.id` 相同，SDK 会在每个 Profile 独立的 `chrome.storage.local` 持久化唯一 `instance_id`（`<extensionId>@inst-<8位随机hex>`），互不顶号。
   - 配置支持两级继承（扩展级默认 → 实例级覆盖），可只给工作号开启 `auto_report` 或打标 `label: "work"`；派发指令可精确指定 `--instance` 或 `--profile work`，绝不串号。
3. **动态指令与强扩展性（服务端零硬编码）**：
   - 服务端不写死任何插件名或指令列表；插件运行期可随时调用 `bus.registerCommand(name, spec)` / `bus.unregisterCommand(name)`，SDK 自动通过 `capabilities.update` 帧实时同步服务端；也支持 `onUnknownCommand(cmd, params, ctx)` 通配处理器。
4. **小指令走 WebSocket，大产物走 HTTP**：
   - 控制帧、心跳、进度与轻量 JSON 结果毫秒级走 WS；多 MB 文件/图片（`artifacts`）自动走 HTTP `/complete` 或 `/artifacts` 落盘，规避 WS 帧体积上限。

## 新扩展 3 步接入（服务端零改动）

1. **在 `sdk/sync.mjs` 的 `TARGETS` 增加一行**，运行 `node sdk/sync.mjs` 把 SDK 分发到新扩展目录（Classic SW 用 `classic`，`"type": "module"` 用 `esm`）。
2. **在扩展 `manifest.json`** 增加权限 `"alarms"` 与 host 权限 `"http://127.0.0.1:9090/*"`、`"http://localhost:9090/*"`。
3. **在扩展 `background/service-worker.js`** 声明自己的指令表并启动（15 行代码）：

```javascript
// Classic SW: importScripts('../shared/agent-bus-client.js'); const { createAgentBusClient } = globalThis.AgentBusClient;
// ESM SW:     import { createAgentBusClient } from '../core/agent-bus-client.js';

const bus = createAgentBusClient({
  extensionId: 'my-new-extension',
  name: '我的新扩展',
  onConfigUpdate: async (cfg) => {
    // 服务端单向下发 auto_report / heartbeat_interval_sec / extra 时触发
  },
  commands: {
    'myext.do_something': {
      description: '执行具体任务',
      paramsSchema: { url: 'string' },
      handler: async (params, ctx) => {
        await ctx.reportProgress(50, '处理中...');
        return { ok: true, echo: params.url };
        // 如需直接落盘文件/图片，返回：
        // return { __busEnvelope: true, outputDir: 'D:\\out', subfolder: 'doc1', artifacts: [{ path: 'a.md', content_utf8: '# Hi' }], result: { ok: true } };
      }
    }
  }
});
bus.start();
```

## 线协议速查（IoT 帧）

| 方向 | 帧类型 | 用途 |
| --- | --- | --- |
| 插件 → 服务端 | `hello` | 注册 `extension_id`、版本与 `commands` 能力清单 |
| 插件 → 服务端 | `ping` | 心跳保活（默认 20s，同时保持 MV3 SW 存活） |
| 插件 → 服务端 | `command.progress` / `command.result` / `command.error` | 上报进度、返回轻量结果或失败诊断 |
| 插件 → 服务端 | `telemetry` | 仅在 `auto_report === true` 时发送自主遥测 |
| 服务端 → 插件 | `hello.ack` | 注册确认 + 首次下发设备影子 `config` |
| 服务端 → 插件 | `pong` | 心跳响应 |
| 服务端 → 插件 | `config.push` | 服务端单向实时下发配置（含 `auto_report`） |
| 服务端 → 插件 | `command.dispatch` | 毫秒级下发 Agent 指令 |

## 5. 内核 vs. 应用分离（免频繁发版）

- **稳定微内核（在插件内，装一次长期不发版）**：SDK 自动按 `manifest.json` 权限注册内置原语 `sys.ping`、`sys.tabs.*`（`list`/`open`/`close`）、`sys.dom.*`（纯声明式 CSS 选择器 `query`/`scroll`/`act`，零 `eval`，100% 符合 Chrome MV3 CSP）、`sys.storage.get`，再加上少量站点专属原生能力（如 `feishu.export`）。
- **动态应用层（在服务端 `omni-relay-server` `presets/extension_apps.json`，随时热新增/改版，用户完全不用更新插件）**：通过声明式多步工作流把内核原语与原生能力组合为新应用，全程自动锁定在同一个 Chrome Profile 实例内执行，并支持 `finally_steps` 清理临时标签页：

```bash
# 查看服务端已部署的应用
node D:\omni-relay-server\bin\ext-bus.mjs apps

# 热部署一个新应用（零扩展发版）
node D:\omni-relay-server\bin\ext-bus.mjs app-set --file my-new-app.json

# 在指定账号 Chrome 实例运行应用
node D:\omni-relay-server\bin\ext-bus.mjs app-run extract_page_links --profile work --param url=https://example.com --json
```

## 常用维护命令

```bash
# 分发 SDK 到所有已接入扩展
node D:\my-chrome-extions\sdk\sync.mjs

# 校验所有扩展副本与 sdk/ 零漂移
node D:\my-chrome-extions\sdk\sync.mjs --check

# 本地 Agent 黑盒驱动 CLI
node D:\omni-relay-server\bin\ext-bus.mjs list
node D:\omni-relay-server\bin\ext-bus.mjs config-set <extension_id> --auto-report false
node D:\omni-relay-server\bin\ext-bus.mjs run --preset <preset_name> --param key=val --wait 120 --json
```
