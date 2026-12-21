import { manage } from './daemon-client.js';
import { setTimeout as delay } from 'node:timers/promises';
import { config } from './config.js';
import { notifyMarkdown } from './dingtalk.js';

async function run() {
  const command = process.argv[2] ?? 'check';
  if (!['login', 'check', 'snapshot', 'watch', 'test-notification'].includes(command)) {
    throw new Error(`不支持的命令：${command}。可用命令为 login、check、snapshot、watch、test-notification。`);
  }
  if (command === 'test-notification') {
    const notification = await notifyMarkdown({ title: 'autonpms 通知测试', text: '### autonpms 通知测试\n\n钉钉机器人通知链路已接通。' });
    if (!notification.sent) {
      throw new Error(`未发送测试提示：${notification.reason}。请检查 .env 中的钉钉配置。`);
    }
    console.log('钉钉测试提示发送成功。');
    return;
  }
  if (command === 'watch') {
    if (!Number.isFinite(config.pollIntervalMs) || config.pollIntervalMs < 1000) {
      throw new Error('NPMS_POLL_INTERVAL_MS 必须大于或等于 1000。');
    }
    let stopping = false;
    const controller = new AbortController();
    const stop = () => {
      stopping = true;
      controller.abort();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    while (!stopping) {
      try {
        const { result } = await manage('scan');
        console.log(`[NPMS] ${new Date().toISOString()} 采集 ${result.count} 条未解决缺陷。`);
      } catch (error) {
        console.error(`[NPMS] ${error.message}`);
      }
      if (!stopping) {
        await delay(config.pollIntervalMs, undefined, { signal: controller.signal }).catch((error) => {
          if (error.name !== 'AbortError') {
            throw error;
          }
        });
      }
    }
    return;
  }
  const { result } = await manage(command);
  if (command === 'login') {
    console.log(result === '已登录' ? 'NPMS 已登录' : '请在浏览器中完成扫码，管理面板会自动更新登录状态。');
  } else {
    console.log(JSON.stringify(result, null, 2));
  }
}

run().catch((error) => {
  console.error(`[NPMS] ${error.message}`);
  process.exitCode = 1;
});
