# QHarness 初版验收

2026-11-26，在 Windows、Node.js 24.22.2 下，根据《工作台运行时与验收约定》验证 M1–M4。示例入口使用浏览器存储和内置回复。工程入口连接真实本机服务、SQLite 和私有任务目录。

| 交付 | 验证路径及证据 |
| --- | --- |
| M1 · 对话与代码 | CLI 创建任务并可读取服务记录。网页打开改动，选行评审和追问，预览并接受局部修改；普通对话可停止、刷新和重试。私有目录与原工程的内容分别断言。[轮次记录](acceptance-turns.md) · [工程和快照操作](acceptance-operations.md) |
| M2 · 历史、阶段与同步 | 单击预览、双击切换、从旧轮继续、只引用结论再合入代码、撤销后保留无关修改。CLI 与 HTTP 端到端测试覆盖版本化预设、旧任务自有副本、同 ID 并发请求、过期版本和事件游标续订。生成 1,020 节点的树检验键盘和窄屏操作。[浏览器与 CLI](acceptance-clients.md) · [HTTP 回归](../packages/server/tests/workbench-http.test.ts) |
| M3 · 单轮双模型 | 可记录适配器核对两次独立初答和两次交叉复核。四种决定逐一核对下一轮实际输入。真实连接使用 DeepSeek 的 `deepseek-flash` 与 `deepseek-v4-pro`，两次独立回答及两次交叉复核均完成，选择 B 已保存。首次尝试的 Codex OAuth 连接返回凭据已过期。可用 `QHARNESS_LIVE_SECOND_DEEPSEEK_MODEL=deepseek-v4-pro` 指定临时验收模型。[真实连接脚本](../packages/server/scripts/verify-live.mjs) · [轮次记录](acceptance-turns.md) |
| M4 · 独立候选 | 测试适配器按固定场景产生候选和盲评，工具写入真实文件。两组独立的 MSVC/CMake/CTest 构建并行执行。让 A 的一项验收失败并被推荐，手动采纳 B 后核对代码、依据和验证记录。网页覆盖候选退修、预览、取消和采纳。[候选验收](acceptance-candidates.md) |

## 检查与复跑

- `npm run typecheck` 通过。全量 Vitest 运行通过 13 个测试文件、39 个测试。增加相同请求 ID 并发发送的断言后，再次运行工程导入与普通编辑端到端用例并通过。
- `npm run release` 构建网页、服务和 CLI 并生成 npm 包。干净的临时目录安装包后，使用包内 CLI 的 `doctor` 拉起后台服务，健康检查、网页首页及入口脚本均成功返回。
- 在 Windows 上运行含 MSVC 的测试时可用短路径作为本次进程的 `TEMP` 和 `TMP`，使编译工具能写入构建临时文件。浏览器脚本使用本机 Chrome，运行方法见各专题记录。
- TypeScript 检查、自动化的记录适配器与真实供应商验证分别记录。模型身份、快照和持久化状态以实际任务记录为准。
