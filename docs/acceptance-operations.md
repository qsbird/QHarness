# 代码操作、工具授权与连接测试

2026-11-26，在 Windows x64、Node.js 24.22.2 上以 `fixtures/sample-cpp-cmake` 的临时副本验收。文件、Git 暂存区、SQLite、HTTP 服务和 ACP 子进程均实际读写。模型连接测试使用本地协议测试进程，返回确定的答复。

| 操作 | 实测结果 |
| --- | --- |
| 合并、撤销与应用到工程 | 先带入来源结论，目标代码哈希保持原值。再合入来源代码，撤销指定来源后，目标的其他代码保留。Chrome 打开生产构建，依次在节点菜单预览合并、确认合并、应用到工程、撤销一轮。文件内容与操作顺序一致。 |
| 真实工程与暂存区 | 在真实 Git 仓库暂存 `src/main.cpp`，随后人工再次修改该文件。预览将这份人工修改纳入目标快照，补丁只列出需应用的另一个文件。应用后，人工修改仍在，`.git/index` 与操作前逐字节相同。 |
| 历史代码与小改 | 能读取删除前的文件版本。合并遇到冲突时可查看两侧并选择解决方式。对小改选区增插行后，会在唯一命中时生成新预览；相同文本出现两处时要求重新选择。 |
| 重试与恢复 | 构造两文件补丁只写完第一个文件的中断状态，关闭并重新打开数据库。恢复补全第二个文件。第一个文件的修改时间不变，工作位置与提案仍指向同一节点。 |
| 模型连接与授权 | CLI 发起 `qh model test`，完成本地 ACP 握手、选模与问答。在真实 ACP 写请求到达后，CLI 可逐次允许、拒绝或中断轮次。拒绝越出工作目录的写入，读操作直接继续。重复同一决定返回原记录，改为相反决定返回 HTTP 409。 |
| 网页处理工具请求 | 在 Chrome 的工程选择器中将“ACP 写入授权”改为“逐次确认”。实际写请求到达后，当前任务显示工具名和目标路径。点击“仅允许这一次”，请求变为已允许，当前轮次完成。终端的 `qh task list --needs-me` 同样可找到正在等待的任务。 |

## 复跑

在仓库根目录安装依赖后执行。三个测试文件共 7 项通过，两个生产构建浏览器流程另行实测。

```powershell
npx vitest run packages/server/tests/operations.test.ts packages/server/tests/management.test.ts packages/agent-core/tests/acp-client.test.ts
npm run typecheck --workspace=@qharness/web
npm run build --workspace=@qharness/web
```
