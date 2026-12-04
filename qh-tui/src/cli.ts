#!/usr/bin/env node
import { resolve } from 'node:path';
import { writeSync } from 'node:fs';

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log('用法: qh-tui <Git 项目目录>\nTab 在聊天与轮次树之间切换。/gh、/qh 或 F6 也可打开轮次树。');
    return;
  }
  if (args.length !== 1) throw new Error('用法: qh-tui <Git 项目目录>');
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('请在交互式终端中启动 QHarness');
  process.stdout.write('正在打开项目并核对工作区…\n');
  const [{ Harness }, { createNativeUI }] = await Promise.all([
    import('./harness.js'),
    import('./native-ui.js'),
  ]);
  const ui = createNativeUI();
  const app = await Harness.open(resolve(args[0]!), { nodeSummaries: true, pi: { extensionFactories: [ui.extension] } });
  try {
    await ui.run(app);
  } finally {
    await app.close();
  }
  // A Windows console can retain a pending stdin read after leaving raw mode.
  // Session state and the project lock have both been finalized at this point.
  process.exit(0);
}
void main().catch((err) => {
  writeSync(2, (err instanceof Error ? err.message : String(err)) + '\n');
  process.exit(1);
});
