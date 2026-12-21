import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

if (Number(process.versions.node.split('.')[0]) < 20) {
  throw new Error('AutoNPMS 需要 Node.js 20 或更高版本及 npm');
}

const bundle = fileURLToPath(new URL('./runtime/', import.meta.url));
const base = path.join(os.homedir(), '.autonpms');
const pointer = path.join(base, 'project-root.txt');
const legacy = fs.existsSync(pointer) ? fs.readFileSync(pointer, 'utf8').trim() : '';
const home = path.resolve(process.env.AUTONPMS_HOME || (legacy && fs.existsSync(legacy) ? legacy : base));
process.env.AUTONPMS_HOME = home;
fs.mkdirSync(path.join(home, '.npms'), { recursive: true, mode: 0o700 });
const cache = path.join(home, '.npms', 'runtime');
fs.mkdirSync(cache, { recursive: true });

const files = ['package.json', 'package-lock.json', ...fs.readdirSync(path.join(bundle, 'src')).sort().map(name => 'src/' + name)];
const hash = createHash('sha256').update(process.platform + process.arch + process.versions.modules);
for (const file of files) {
  hash.update(file).update(fs.readFileSync(path.join(bundle, file)));
}
const target = path.join(cache, hash.digest('hex').slice(0, 20));
const entry = path.join(target, 'src', 'mcp-server.js');

function install() {
  const staging = fs.mkdtempSync(path.join(cache, 'install-'));
  try {
    fs.mkdirSync(path.join(staging, 'src'));
    for (const file of files) {
      fs.copyFileSync(path.join(bundle, file), path.join(staging, file));
    }
    console.error('AutoNPMS 正在初始化本地运行环境…');
    const args = ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline'];
    const windows = process.platform === 'win32';
    const npm = windows ? path.join(process.env.SystemRoot, 'System32', 'cmd.exe') : 'npm';
    execFileSync(npm, windows ? ['/d', '/c', 'npm.cmd', ...args] : args, {
      cwd: staging, stdio: ['ignore', 2, 2], windowsHide: true, timeout: 180000
    });
    // 只发布完整目录，其他客户端可复用先完成的安装。
    try {
      fs.renameSync(staging, target);
    } catch (error) {
      if (!fs.existsSync(entry)) {
        throw error;
      }
    }
  } finally {
    fs.rmSync(staging, { recursive: true, force: true, maxRetries: 3 });
  }
}

if (!fs.existsSync(entry)) {
  install();
}
await import(pathToFileURL(entry).href);
