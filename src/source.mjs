import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

export function shortText(value, max = 180) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

export function isoDate(value) {
  if (typeof value !== 'string') return '';
  const day = value.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return '';
  const timestamp = Date.parse(day);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === day ? day : '';
}

function timestamp(value) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  if (text.length === 10) return isoDate(text);
  return isoDate(text) && /^\d{4}-\d{2}-\d{2}T/.test(text) && /(?:Z|[+-]\d{2}:\d{2})$/.test(text) && Number.isFinite(Date.parse(text)) ? text : '';
}

export function normalizeSource(raw, config = {}) {
  const fields = config.fields ?? {};
  const sourceCases = raw?.[fields.cases ?? 'cases'];
  const sourceShipments = raw?.[fields.shipments ?? 'shipments'];
  if (!Array.isArray(sourceCases) || !Array.isArray(sourceShipments)) throw new Error('來源需要兩個資料陣列');
  const cases = sourceCases.map((row) => {
    const field = (key) => row?.[fields.case?.[key] ?? key];
    const id = shortText(field('id'), 100);
    const assignee = shortText(field('assignee'), 80);
    const status = shortText(field('status'));
    const sourceType = shortText(field('type'));
    const type = config.typeMap?.[sourceType] ?? sourceType;
    const createdAt = isoDate(field('createdAt'));
    const updatedAt = timestamp(field('updatedAt'));
    const rawClosedAt = field('closedAt');
    const closedAt = isoDate(rawClosedAt);
    const activity = field('activityDates') ?? [];
    if (!id || !assignee || !status || !['general', 'incident'].includes(type) || !createdAt || !updatedAt
      || isoDate(updatedAt) < createdAt || (rawClosedAt && (!closedAt || closedAt < createdAt))
      || !Array.isArray(activity) || activity.some((day) => !isoDate(day))) throw new Error('工單欄位不完整或日期格式錯誤');
    return { id, assignee, status, type, createdAt, updatedAt, closedAt,
      issue: shortText(field('issue')), session: shortText(field('session')),
      activityDates: [...new Set([...activity.map(isoDate), isoDate(updatedAt), ...(closedAt ? [closedAt] : [])])].sort() };
  });
  if (new Set(cases.map((row) => JSON.stringify([row.type, row.id]))).size !== cases.length) throw new Error('同類工單編號重複');
  const shipments = sourceShipments.map((row) => {
    const field = (key) => row?.[fields.shipment?.[key] ?? key];
    const item = { session: shortText(field('session')), status: shortText(field('status')), updatedAt: isoDate(field('updatedAt')) };
    if (Object.values(item).some((value) => !value)) throw new Error('出貨欄位不完整');
    return item;
  });
  return { cases, shipments };
}

export function sourceReader(config, env = process.env, fetcher = fetch) {
  if (config.kind === 'file') {
    const path = resolve(config.path);
    return async () => normalizeSource(JSON.parse(await readFile(path, 'utf8')), config);
  }
  if (config.kind !== 'https') throw new Error('資料來源 kind 必須是 file 或 https');
  const url = new URL(config.url);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('資料來源需要 HTTPS，憑證請放環境變數');
  const key = config.tokenEnv;
  if (key && (!/^[A-Z_][A-Z_0-9]*$/.test(key) || !env[key])) throw new Error('資料來源缺少指定的環境變數');
  return async () => {
    const headers = { Accept: 'application/json' };
    if (key) headers.Authorization = 'Bearer ' + env[key];
    const response = await fetcher(url, { headers, redirect: 'error', signal: AbortSignal.timeout(4500) });
    if (!response.ok) throw new Error('資料來源暫時無法讀取');
    return normalizeSource(await response.json(), config);
  };
}
