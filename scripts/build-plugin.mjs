import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const output = path.join(root, 'plugins/autonpms/runtime');
const check = process.argv.includes('--check');
const sources = [
  'approval.js', 'bug-filters.js', 'bug-source.js', 'cli.js', 'config.js', 'daemon-cli.js', 'daemon-client.js',
  'daemon.js', 'scheduler.js', 'delivery-plan.js', 'dingtalk.js', 'dingtalk-stream.js', 'dingtalk-inbox.js', 'inspection.js', 'mcp-server.js', 'npms-browser.js', 'npms-session.js',
  'merge.js', 'panel.css', 'panel.html', 'panel.js', 'pull-requests.js', 'state-store.js', 'validation.js', 'workitem-health.js', 'workitem-queue.js', 'workspace-repos.js'
];
const files = ['package.json', 'package-lock.json', ...sources.map(name => 'src/' + name)];
for (const file of files) {
  const source = path.join(root, file);
  const target = path.join(output, file);
  const content = fs.readFileSync(source, 'utf8').replaceAll('\r\n', '\n');
  if (check) {
    if (!fs.existsSync(target) || fs.readFileSync(target, 'utf8').replaceAll('\r\n', '\n') !== content) {
      throw new Error(file + ' 未同步，请运行 npm run plugin:build');
    }
  } else {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
}
for (const file of fs.readdirSync(output, { recursive: true })) {
  if (file !== 'src' && !files.includes(file.replaceAll('\\', '/'))) {
    throw new Error('插件运行目录存在未列入清单的文件 ' + file);
  }
}
console.log('插件运行文件校验完成', files.length);
