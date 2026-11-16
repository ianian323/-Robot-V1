import { isoDate } from './source.mjs';

const reportRoles = new Set(['staff', 'supervisor', 'admin']);
const managers = new Set(['supervisor', 'admin']);
const formatCase = (row) => `${row.type === 'general' ? '一般' : '問題事件'}｜${row.id}｜${row.status}｜${row.issue || '未分類'}`;

export function periodNow(now) {
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Taipei' }).format(now);
  return [today.slice(0, 8) + (Number(today.slice(-2)) < 15 ? '01' : '15'), today];
}

export function checkPeriod(start, end) {
  return Boolean(isoDate(start) === start && isoDate(end) === end && start && end && start <= end);
}

function rank(rows, key) {
  const counts = new Map();
  for (const row of rows) if (row[key]) counts.set(row[key], (counts.get(row[key]) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-TW')).slice(0, 3)
    .map(([name, count]) => `${name}（${count} 件）`).join('、') || '無';
}

export function reportText(rows, start, end, label) {
  const inPeriod = (day) => day && day >= start && day <= end;
  const created = rows.filter((row) => inPeriod(row.createdAt)).length;
  const handled = rows.filter((row) => inPeriod(row.createdAt) || row.activityDates.some(inPeriod));
  const closed = handled.filter((row) => row.closedAt && row.closedAt <= end);
  const ages = closed.map((row) => (Date.parse(row.closedAt) - Date.parse(row.createdAt)) / 86400000);
  const backlog = rows.filter((row) => row.createdAt <= end && (!row.closedAt || row.closedAt > end));
  const longest = backlog.map((row) => (Date.parse(end) - Date.parse(row.createdAt)) / 86400000).sort((a, b) => b - a);
  return [
    `雙週報｜${label}`, `${start} ～ ${end}`,
    `本期實際處理 ${handled.length} 件｜本期新增 ${created} 件`,
    `截至期末已結案 ${closed.length} 件｜未結案 ${handled.length - closed.length} 件`,
    `結案率 ${handled.length ? (closed.length / handled.length * 100).toFixed(1) + '%' : '無樣本'}`,
    `平均結案 ${ages.length ? (ages.reduce((sum, age) => sum + age, 0) / ages.length).toFixed(1) + ' 天' : '無樣本'}`,
    `1～3 天完成 ${ages.filter((age) => age >= 1 && age <= 3).length} 件`,
    `超過 5 天未結 ${longest.filter((age) => age > 5).length} 件｜最久 ${longest.length ? longest[0] + ' 天' : '無'}`,
    `問題前三名｜${rank(handled, 'issue')}`, `場次前三名｜${rank(handled, 'session')}`,
  ].join('\n');
}

export async function answer(text, userId, { store, readSource, allowCrossCase, now = () => new Date() }) {
  const input = text.trim();
  if (/^我的\s*id$/iu.test(input)) return userId ? `你的 LINE ID\n${userId}` : '目前無法辨認 LINE ID。';
  const user = store.user(userId);
  if (!user?.active) return '此 LINE 帳號尚未獲得授權。可輸入「我的 ID」，再私下交給管理員綁定。';
  const { role, name } = user;
  if (input === '幫助') {
    return [
      '出貨 1105｜查出貨來源',
      '最近出貨｜讀已發布公告',
      ...(reportRoles.has(role) ? ['我的案件', '查工單 DEMO-001', '雙週報 2026-11-01 2026-11-14'] : []),
      ...(managers.has(role) ? ['全體雙週報 2026-11-01 2026-11-14'] : []),
    ].join('\n');
  }
  if (/^最近出貨(?:\s|$)/u.test(input)) {
    const published = store.published();
    if (!published) return '尚未發布出貨公告。';
    const query = input.slice('最近出貨'.length).trim().toLowerCase();
    const rows = published.body.split('\n').filter((line) => line.toLowerCase().includes(query));
    return rows.length ? ['最近出貨｜' + published.date, ...rows].join('\n') : '公告中查無符合進度。';
  }
  const shipment = input.match(/^出貨[\s:：]+(.+)$/u);
  if (shipment) {
    const { shipments } = await readSource();
    const rows = shipments.filter((row) => row.session.toLowerCase().includes(shipment[1].trim().toLowerCase()));
    return rows.slice(0, 12).map((row) => `${row.session}｜${row.status}｜更新 ${row.updatedAt}`).join('\n') || '查無此場次。';
  }
  const report = input.match(/^(全體)?雙週報(?:\s+(\S+)\s+(\S+))?$/u);
  if (report) {
    if (!reportRoles.has(role) || (report[1] && !managers.has(role))) return '你的角色無權查詢這份報表。';
    const [start, end] = report[2] ? [report[2], report[3]] : periodNow(now());
    if (!checkPeriod(start, end)) return '日期格式範例：雙週報 2026-11-01 2026-11-14';
    const { cases } = await readSource();
    const result = reportText(report[1] ? cases : cases.filter((row) => row.assignee === name), start, end, report[1] ? '全體' : name);
    const manual = report[1] ? [] : store.manual(name, start, end);
    return [result, ...manual.map((entry, i) => `${['工作重點', '卡關對象', '卡關說明', '後續追蹤'][i]}｜${entry || '未填'}`)].join('\n');
  }
  const search = input.match(/^(?:查工單|搜尋案件)\s+(.+)$/u);
  if (input === '我的案件' || search) {
    if (!reportRoles.has(role)) return '你的角色無權查詢工單。';
    const { cases } = await readSource();
    const visible = input !== '我的案件' && (managers.has(role) || allowCrossCase) ? cases : cases.filter((row) => row.assignee === name);
    const query = search?.[1].trim().toLowerCase();
    const matches = query ? visible.filter((row) => [row.id, row.issue, row.session, row.status].some((s) => s.toLowerCase().includes(query))) : visible;
    const sorted = [...matches].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return sorted.length ? [`找到 ${sorted.length} 件`, ...sorted.slice(0, 20).map(formatCase)].join('\n') : '查無可顯示的案件。';
  }
  return '輸入「幫助」可以查看指令與日期格式。';
}
