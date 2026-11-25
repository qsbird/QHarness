# QHarness

QHarness 是一个本地开发工作台。同一个任务可以在网页和 `qh` 终端之间继续。左侧会话树保留实现、评审、代码选区讨论和采纳记录，右侧按轮展示对话与改动。

## 打开图形界面

需要 Node.js 24 和 Git。在仓库根目录运行以下命令。

```powershell
npm ci
npm run build
npm run qh -- doctor
```

[打开示例工作台](http://127.0.0.1:3840/?demo=1)。示例的六轮对话保存在当前浏览器，可以直接体验，不需要模型凭据。第 06 轮展示代码改动，第 05 轮展示两份交叉复核后的答复。从左下角「工程与模型」导入自己的工程、设置连接，随后通过顶部工程选择器进入真实任务。

开发界面时运行 `npm run dev`，通过 [开发服务器](http://127.0.0.1:5173/?demo=1) 使用热更新。请在开发服务和打包服务之间选择一个使用 3840 端口。

## 在工作台中操作

| 想做的事 | 操作 |
| --- | --- |
| 回看一轮 | 单击树节点。双击切换工作位置，右键打开分支、合并和撤销操作。桌面可拖动树右缘调整宽度，Ctrl+B 收起侧栏。 |
| 评审一次修改 | 打开「本轮变更」，点「评审本轮」，或点击代码行、Shift 点击第二行选取范围。输入框可切换追问与小改。 |
| 对照两份回答 | 打开「本轮双模型」或输入 `/discuss`。两位模型独立作答并交换初答，然后可以选择 A、B、A+B，或直接继续。 |
| 新建工作流 | 点「新建任务」，选择或自定义预设。点击任务标题旁的阶段按钮查看或推进阶段。 |
| 将改动写回原工程 | 真实任务在私有工作区中执行。在节点菜单预览「应用到工程」，确认后写回。 |

## 终端与安装包

```powershell
npm run qh -- init F:\Projects\MyProject
npm run qh -- task new "修复整数除法的边界条件" --preset bug --project F:\Projects\MyProject
npm run qh -- web --task <任务ID>
npm run qh -- diff --task <任务ID>
```

`npm run release` 在 `dist` 生成含网页、服务和终端入口的 npm 包。用 `npm install -g ./dist/qharness-0.1.0.tgz` 安装后可直接运行 `qh help`。真实模型使用「工程与模型」里配置的连接。默认服务监听本机 3840 端口，数据目录可用 `QHARNESS_DATA_DIR` 设置。

[界面与交互](docs/workbench-interaction-spec.md) · [运行时与验收约定](docs/workbench-runtime-contract.md)
