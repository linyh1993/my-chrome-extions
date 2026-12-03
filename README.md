# my-chrome-extions

个人 Chrome 扩展项目集合。所有扩展均按 Manifest V3 编写。

## 活跃项目（全部已接入 `omni-relay-server` 统一 Agent 指令总线）

| 目录 | 说明 | Agent 指令前缀 |
|------|------|----------------|
| [`feishu-doc-exporter/`](feishu-doc-exporter/) | **推荐安装**：飞书 / Lark 云文档与知识库一键导出为 Markdown + 本地图片（免解压直存） | `feishu.*` (`feishu.export`, `feishu.inspect`, `feishu.list_tabs`) |
| [`google-serp-extractor/`](google-serp-extractor/) | **推荐安装**：Google 搜索与 SEO（AITDK + Keywords Everywhere）数据提取器 | `serp.*` (`serp.search_and_extract`, `serp.extract_active`, `serp.list_tabs`) |
| [`omni-relay/`](omni-relay/) | **推荐安装**：通用多平台（X, Reddit 等）数据与流量中继器 | `relay.*` (`relay.status`, `relay.set_enabled`, `relay.attach_tabs`, `relay.open_and_capture`) |
| [`super-x/`](super-x/) | **推荐安装**：X (Twitter) 全能聚合套件 | `superx.*` (`superx.status`, `superx.toggle_feature`, `superx.get_stats`) |
| [`x-comment-cleaner/`](x-comment-cleaner/) | **推荐安装**：X 垃圾评论与引流 Bot 拦截助手（独立扩展） | `cleaner.*` (`cleaner.get_settings`, `cleaner.update_settings`, `cleaner.enqueue_batch_block`) |

> 统一 IoT 双向指令总线接入规范与唯一 SDK 源码：[`sdk/README.md`](sdk/README.md)（分发/校验：`node sdk/sync.mjs --check`）；服务端端点：`ws://127.0.0.1:9090/api/v1/extensions/ws` + `/api/v1/extensions/*`。

## 归档项目

| 目录 | 说明 |
|------|------|
| [`archive/legacy-extensions/`](archive/legacy-extensions/) | 已归档的历史独立扩展快照（`x-suite`, `reddit-scraper-extension`, `x-comment-filter`, `traffic-relay`，勿加载） |
| [`archive/inactive-projects/`](archive/inactive-projects/) | 已停用的历史独立项目（`traffic-relay`, `chrome-capture-toolkit`，默认勿读） |

## 开发入口

- Agent 入口地图：[AGENTS.md](AGENTS.md)
- Chrome 扩展规则：[rules/chrome-extension-guide.md](rules/chrome-extension-guide.md)
- 通用编码准则：[rules/andrej-karpathy-coding-guidelines.md](rules/andrej-karpathy-coding-guidelines.md)
