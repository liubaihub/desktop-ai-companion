import { build } from 'vite';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
await build({ configFile: false, root: path.join(root, 'tests', 'browser'), base: './', publicDir: path.join(root, 'src', 'renderer', 'public'),
  build: { outDir: path.join(root, '.acceptance-dist'), emptyOutDir: true, target: 'chrome120', rollupOptions: { input: path.join(root, 'tests', 'browser', 'pet3d.html') } } });
const executable = createRequire(import.meta.url)('electron');
const child = spawn(executable, [path.join(root, 'scripts', 'verify-3d.cjs')], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
child.stdout.on('data', () => {}); child.stderr.on('data', () => {});
const code = await new Promise((resolve, reject) => { child.once('exit', resolve); child.once('error', reject); });
console.log('3D renderer acceptance exit:', code, '\nReport:', path.join(root, 'docs', 'validation-3d', 'renderer-acceptance.json'));
process.exitCode = code ?? 1;
