import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { config } from './config.js';

function digest(data) {
  return createHash('sha256').update(data).digest('hex');
}

export function reactivatedAfter(source, timestamp) {
  const feedback = source?.latestFeedback;
  if (!feedback) {
    return false;
  }
  const date = feedback.match(/^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)[,，]/)?.[1];
  return !(Date.parse(date?.replace(' ', 'T') + '+08:00') < Date.parse(timestamp));
}

export function parseSource(text) {
  const lines = text.replaceAll('\r', '').split('\n');
  const start = lines.findIndex(line => /^(重现步骤|复现步骤|问题描述|缺陷描述|Bug描述)\s*[:：]?$/i.test(line.trim()));
  const history = lines.findIndex((line, i) => i > start && /^历史记录/.test(line.trim()));
  const end = lines.findIndex((line, i) => i > Math.max(history, start) && /^(返回|基本信息|项目\/需求\/任务)$/.test(line.trim()));
  const stop = end < 0 ? lines.length : end;
  const description = lines.slice(start < 0 ? 0 : start + 1, history < 0 ? stop : history).join('\n').trim();
  const comments = history < 0 ? '' : lines.slice(history + 1, stop).join('\n').trim();
  const entries = comments.split(/(?=^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d[,，])/m)
    .map(item => item.trim()).filter(Boolean).sort((a, b) => a.slice(0, 19).localeCompare(b.slice(0, 19)));
  const reopened = entries.findLastIndex(item => /(?:重新激活|激活(?:了|。|，|$)|重新打开|打回|退回|回归不通过|验证不通过|测试不通过)/m.test(item));
  return { description, comments, latestFeedback: reopened < 0 ? '' : entries.slice(reopened).join('\n\n') };
}

export function imagePath(filename) {
  if (!/^npms-\d+-[a-f0-9]{64}\.(png|jpg|gif|webp)$/.test(filename)) {
    throw new Error('无效的缺陷图片名');
  }
  return path.join(config.artifactDir, 'analysis', filename);
}

async function imageBytes(page, src) {
  if (/^data:image\/(png|jpeg|gif|webp);base64,/i.test(src)) {
    return Buffer.from(src.slice(src.indexOf(',') + 1), 'base64');
  }
  const url = new URL(src, page.url());
  if (url.origin !== new URL(config.npmsUrl).origin || !/^https?:$/.test(url.protocol)) {
    throw new Error('非 NPMS 图片');
  }
  const response = await page.request.get(url.href, { maxRedirects: 0, timeout: config.timeoutMs });
  try {
    if (!response.ok()) {
      throw new Error('图片下载失败');
    }
    return await response.body();
  } finally {
    await response.dispose();
  }
}

function format(bytes) {
  const prefix = bytes.subarray(0, 12).toString('hex');
  if (prefix.startsWith('89504e470d0a1a0a')) {
    return 'png';
  }
  if (prefix.startsWith('ffd8ff')) {
    return 'jpg';
  }
  if (prefix.startsWith('47494638')) {
    return 'gif';
  }
  if (prefix.startsWith('52494646') && prefix.endsWith('57454250')) {
    return 'webp';
  }
  throw new Error('图片内容无效');
}

export async function collectSource(page, id) {
  const { text, images } = await page.evaluate(() => {
    const markers = [];
    const images = [...document.querySelectorAll('img')].map((img, i) => {
      const marker = document.createTextNode('【NPMS图片' + i + '】');
      img.before(marker);
      markers.push(marker);
      const link = img.closest('a')?.href;
      const original = img.dataset.original || img.dataset.src;
      return { marker: marker.data, src: original || (link && /\.(png|jpe?g|webp|gif)(\?|$)/i.test(link) ? link : img.currentSrc || img.src) };
    });
    const text = document.body.innerText;
    markers.forEach(marker => marker.remove());
    return { text, images };
  });
  const source = parseSource(text);
  const files = new Map();
  let missing = 0;
  for (const { marker, src } of images) {
    if (!source.description.includes(marker) && !source.comments.includes(marker)) {
      continue;
    }
    let replacement;
    try {
      const bytes = await imageBytes(page, src);
      const ext = format(bytes);
      const filename = 'npms-' + id + '-' + digest(bytes) + '.' + ext;
      const target = imagePath(filename);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, bytes);
      if (!files.has(filename)) {
        files.set(filename, { filename, size: bytes.length, mimeType: 'image/' + (ext === 'jpg' ? 'jpeg' : ext) });
      }
      replacement = '![截图' + ([...files.keys()].indexOf(filename) + 1) + '](' + filename + ')';
    } catch {
      missing++;
      replacement = '【图片读取失败】';
    }
    for (const key of Object.keys(source)) {
      source[key] = source[key].replaceAll(marker, replacement);
    }
  }
  return { ...source, images: [...files.values()], missing, revision: digest(JSON.stringify(source)) };
}

export async function readImage(image) {
  const bytes = await fs.readFile(imagePath(image.filename));
  if (!image.filename.includes(digest(bytes))) {
    throw new Error('原图已变化，请重新采集');
  }
  return bytes;
}

export function sourceMarkdown(source) {
  if (!source) {
    return [];
  }
  return [
    ...(source.latestFeedback ? ['## 最近一次打回及后续反馈', source.latestFeedback] : []),
    '## NPMS 原始描述', source.description || '（原文为空）',
    '## 完整历史记录及备注', source.comments || '（无）'
  ];
}
