#!/usr/bin/env node
/**
 * 本地开发安装与同步脚本。
 * 职责：将仓库内的运行时插件文件干净同步到 ~/.gemini/config/plugins/vscode-tasks，
 * 避免带入 .git 或测试目录。
 */

import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const targetDir = process.env.VSCODE_TASKS_PLUGIN_DIR
  ? resolve(process.env.VSCODE_TASKS_PLUGIN_DIR)
  : join(homedir(), '.gemini', 'config', 'plugins', 'vscode-tasks');

const RUNTIME_ENTRIES = [
  'plugin.json',
  'README.md',
  'assets',
  'skills',
  'sidecars',
  'lib',
];

mkdirSync(dirname(targetDir), { recursive: true });
if (existsSync(targetDir)) {
  rmSync(targetDir, { recursive: true, force: true });
}
mkdirSync(targetDir, { recursive: true });

for (const entry of RUNTIME_ENTRIES) {
  const src = join(repoRoot, entry);
  if (!existsSync(src)) continue;
  cpSync(src, join(targetDir, entry), { recursive: true });
}

console.log(`[vscode-tasks] synced plugin to ${targetDir}`);
