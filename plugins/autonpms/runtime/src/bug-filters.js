import { z } from 'zod';
import { config, refreshConfig, saveSettings } from './config.js';

const keywords = z.array(z.string().trim().min(1));
export const bugFilters = z.strictObject({
  ids: keywords, priorities: keywords, types: keywords, creators: keywords,
  assignees: keywords, statuses: keywords,
  projectKeywords: keywords, excludeProjectKeywords: keywords,
  titleKeywords: keywords, excludeTitleKeywords: keywords,
  timeField: z.enum(['createdAt', 'assignedAt', 'updatedAt']),
  startDate: z.iso.date(), endDate: z.iso.date(),
  recentDays: z.number().int().min(1).max(36500)
}).partial().refine(f => !f.startDate || !f.endDate || f.startDate <= f.endDate,
  '开始日期不能晚于结束日期').default({});

export function readFilters() {
  refreshConfig();
  return bugFilters.parse(JSON.parse(config.bugFilters || '{}'));
}

export function saveFilters(filters) {
  if (process.env.NPMS_BUG_FILTERS !== undefined) {
    throw new Error('系统环境变量 NPMS_BUG_FILTERS 正在覆盖本地配置');
  }
  const parsed = bugFilters.parse(filters);
  saveSettings({ NPMS_BUG_FILTERS: JSON.stringify(parsed) });
  return parsed;
}

export function detailFields(text = '') {
  const fields = {};
  for (const line of text.split(/\r?\n/)) {
    const match = line.trim().match(/^(所属项目|所属产品|由谁创建|创建时间|当前指派|指派时间|最后修改|更新时间)[\s：:]+(.+)$/);
    if (match) {
      fields[match[1]] = match[2].trim();
    }
  }
  const date = value => value?.match(/\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2}:\d{2})?/)?.[0] || '';
  return {
    project: fields.所属项目 || fields.所属产品 || '',
    createdAt: date(fields.由谁创建 || fields.创建时间),
    assignedAt: date(fields.当前指派 || fields.指派时间),
    updatedAt: date(fields.最后修改 || fields.更新时间)
  };
}

export function matchesBugFilter(bug, detail, filters, now = Date.now()) {
  const values = bug.cells || [];
  const title = bug.title || values[4] || '';
  const contains = (items, value) => items?.some(item => (value || '').includes(item));
  const includes = (items, value) => !items?.length || contains(items, value);
  if (filters.startDate || filters.endDate || filters.recentDays) {
    const day = detail[filters.timeField || 'createdAt']?.slice(0, 10);
    if (!day || (filters.startDate && day < filters.startDate) || (filters.endDate && day > filters.endDate)) {
      return false;
    }
    if (filters.recentDays) {
      const today = now + 8 * 3600000;
      const from = new Date(today - (filters.recentDays - 1) * 86400000);
      if (day < from.toISOString().slice(0, 10) || day > new Date(today).toISOString().slice(0, 10)) {
        return false;
      }
    }
  }
  return includes(filters.ids, bug.id) && includes(filters.priorities, values[2]) &&
    includes(filters.types, values[3]) && includes(filters.creators, values[5]) &&
    includes(filters.assignees, values[6]) && includes(filters.statuses, detail.status) &&
    includes(filters.projectKeywords, detail.project) && !contains(filters.excludeProjectKeywords, detail.project) &&
    includes(filters.titleKeywords, title) && !contains(filters.excludeTitleKeywords, title);
}
