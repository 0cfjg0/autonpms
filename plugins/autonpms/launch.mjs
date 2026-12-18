import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const localRoot = fileURLToPath(new URL('../..', import.meta.url));
const runtimeFile = path.join(os.homedir(), '.autonpms', 'project-root.txt');
let sourceDir = process.env.AUTONPMS_HOME || localRoot;
if (!process.env.AUTONPMS_HOME && !fs.existsSync(path.join(localRoot, 'src', 'mcp-server.js')) && fs.existsSync(runtimeFile)) {
  sourceDir = fs.readFileSync(runtimeFile, 'utf8').trim();
}
sourceDir = path.resolve(sourceDir);
const serverPath = path.join(sourceDir, 'src', 'mcp-server.js');
if (!fs.existsSync(serverPath)) {
  console.error('请将 AUTONPMS_HOME 设置为 autonpms 项目根目录，并执行 npm ci。');
  process.exitCode = 1;
} else {
  process.env.AUTONPMS_HOME = sourceDir;
  await import(pathToFileURL(serverPath).href);
}
