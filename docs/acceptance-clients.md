# 长会话树与跨端验收

2026-11-26，Windows x64，Node.js 24.22.2，Chrome 157.0.8103.79。临时本机服务连接独立的 SQLite 数据目录。浏览器打开 `qh web --no-open` 返回的任务地址，每条 CLI 命令均启动新的 `qh` 进程。两端连接同一 HTTP 服务。

| 场景 | 实测结果 |
| --- | --- |
| 长会话与折叠 | 初始数据库包含 1,000 个主线节点（含工程基线），另有 10 条评审支线，每条含评审与追问。1,020 个节点中间默认折叠 1,005 个。在 1280 × 840 视口展开后，树同时挂载 20 行。End 能聚焦工程基线，Home 回到首行。重新折叠后按标题找到第 500 轮主线下的评审追问 |
| 网页阅读与 CLI 工作位置 | CLI 先将任务切换到第 12 轮。网页搜索并单击第 8 轮，CLI 仍显示 12；网页双击第 8 轮并确认后，CLI 显示 8 |
| 继续旧轮次 | CLI 从第 8 轮发送一条新消息。返回轮次的主父为 8，网页能搜索到新增轮次。从 CLI 重读共有 1,021 个节点，原第 12 轮仍可读取 |
| 窄屏键盘操作 | 在 390 × 844 视口用 Ctrl+B 打开树，Tab 到搜索框，输入 `#08`，按 Enter 聚焦预览，再按 Enter 打开切换确认并用键盘确认。任务工作位置同步到 CLI |
| 跨端采纳 | CLI 在该位置发起一次双模型讨论，浏览器通过 Tab 和 Enter 选择 B。网页显示“已采纳 B”，独立 CLI 进程读取的选择也为 B。页面无横向溢出，整个验收无浏览器页面错误 |

历史节点由脚本直接写入临时数据库，以控制拓扑和编号。后续切换、继续对话、双模型交叉复核和采纳均经过常规 UI 或 CLI 入口。模型输出使用本地确定性适配器。此处记录挂载行数和功能断言，未测量绘制帧率。

## 复跑

先在仓库根目录安装依赖并运行 `npm run build`。脚本需要可导入的 Playwright，以及本机 Chrome 或 Playwright 管理的 Chromium。若 Playwright 和 Chromium 均已按默认位置安装，可直接运行：

```powershell
node packages/server/scripts/verify-clients.mjs
```

使用已有的外部 Playwright 安装和 Chrome 时，可指定路径：

```powershell
$env:QHARNESS_PLAYWRIGHT_MODULE = 'C:\path\to\node_modules\playwright\index.mjs'
$env:QHARNESS_BROWSER_EXECUTABLE = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
node packages/server/scripts/verify-clients.mjs
```

脚本使用临时项目和随机本机端口。完成后输出包含节点数、挂载行数、跨端工作位置和采纳结果的 JSON，并删除临时项目。任一功能断言失败时返回非零退出码。
