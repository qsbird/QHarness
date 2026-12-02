#!/usr/bin/env node
import { resolve } from 'node:path';
import { writeSync } from 'node:fs';
import { Harness } from './harness.js';
import { runTui } from './tui.js';

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log('用法: qh-tui <Git 项目目录>\nTab 切换轮次树和对话。Ctrl+C 退出。');
    return;
  }
  if (args.length !== 1) throw new Error('用法: qh-tui <Git 项目目录>');
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('请在交互式终端中启动 QHarness');
  const app = await Harness.open(resolve(args[0]!));
  try {
    await runTui(app);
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
