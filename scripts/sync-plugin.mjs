#!/usr/bin/env node
/**
 * 向后兼容的本地同步入口，直接委托给 scripts/install.mjs（附带自毁与软链保护）。
 */

import { installPlugin, REPO_ROOT, resolveTargetDir } from './install.mjs';

const targetDir = resolveTargetDir();
const result = installPlugin({ sourceDir: REPO_ROOT, targetDir, link: false });
console.log(`[agy-run] synced v${result.version} (${result.mode}) to ${result.targetDir}`);
