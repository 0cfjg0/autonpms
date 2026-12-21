import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { manage } from './daemon-client.js';

const action = process.argv[2] || 'status';
try {
  if (['install', 'uninstall'].includes(action)) {
    if (process.platform !== 'win32') {
      throw new Error('仅支持 Windows 登录自启');
    }
    const script = action === 'install' ? `
      $shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut($file)
      $shortcut.TargetPath = $env:NPMS_NODE
      $shortcut.Arguments = '"' + $env:NPMS_CLI + '" panel'
      $shortcut.WorkingDirectory = Split-Path $env:NPMS_CLI
      $shortcut.WindowStyle = 7
      $shortcut.Save()
    ` : 'if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file }';
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference='Stop'; $file=Join-Path ([Environment]::GetFolderPath('Startup')) 'AutoNPMS.lnk'; " + script],
    { windowsHide: true, env: { ...process.env, NPMS_NODE: process.execPath, NPMS_CLI: fileURLToPath(import.meta.url) } });
    console.log(action === 'install' ? '已启用登录自启' : '已取消登录自启');
  } else {
    if (!['status', 'logs', 'panel', 'start', 'shutdown'].includes(action)) {
      throw new Error('未知后台命令');
    }
    console.log(JSON.stringify(await manage(action === 'start' ? 'panel' : action), null, 2));
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
