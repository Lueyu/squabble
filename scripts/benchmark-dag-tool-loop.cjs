#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const tsxCli = path.resolve(__dirname, '../node_modules/tsx/dist/cli.mjs');
const target = path.resolve(__dirname, 'benchmark-dag-tool-loop.ts');
const result = spawnSync(process.execPath, [tsxCli, '--tsconfig', 'tsconfig.node.json', target, ...process.argv.slice(2)], {
  cwd: path.resolve(__dirname, '..'),
  stdio: 'inherit',
  env: process.env,
});
process.exit(result.status ?? 1);
