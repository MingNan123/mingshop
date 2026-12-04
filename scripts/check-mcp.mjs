#!/usr/bin/env node
import { rmSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const checkConfig = join(root, 'mcp', `.wrangler-check.${process.pid}.jsonc`);
function run(args) {
  const [tool, ...rest] = args;
  const directory = join(root, 'node_modules', tool === 'tsc' ? 'typescript' : 'wrangler');
  const metadata = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
  const entry = typeof metadata.bin === 'string' ? metadata.bin : metadata.bin?.[tool];
  if (!entry) throw new Error(`Missing installed command: ${tool}`);
  // A shell splits the checkout directory at spaces on Windows. Invoke the
  // locked Node entry directly and keep every path as one argument.
  const result = spawnSync(process.execPath, [join(directory, entry), ...rest], {
    cwd: root,
    stdio: 'inherit',
  });
  if (result.error) {
    console.error(result.error);
    throw result.error;
  }
  if (result.status !== 0) throw new Error(`MCP check failed (${result.status ?? 1})`);
}

try {
  const template = readFileSync(join(root, 'mcp', 'wrangler.template.jsonc'), 'utf8')
    .replace(/__NAME__/g, 'minshop-check')
    .replace(/__DB_NAME__/g, 'minshop-check-db')
    .replace(/__DB_ID__/g, '00000000-0000-0000-0000-000000000000');
  writeFileSync(checkConfig, template);

  run(['tsc', '-p', join(root, 'mcp', 'tsconfig.json'), '--noEmit']);
  run(['wrangler', 'deploy', '--config', checkConfig, '--dry-run']);
} finally {
  rmSync(checkConfig, { force: true });
}
