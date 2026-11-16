import { createServer } from 'node:http';
import { createHmac, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile, readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { answer, checkPeriod, reportText } from './bot.mjs';
import { sourceReader, isoDate, shortText } from './source.mjs';
import { openStore } from './store.mjs';

const read = promisify(readFile);
const page = readFileSync(new URL('./admin.html', import.meta.url));
const ui = readFileSync(new URL('./admin.js', import.meta.url));
const styles = readFileSync(new URL('./style.css', import.meta.url));
const roles = ['user', 'staff', 'supervisor', 'admin'];
const demoPeople = [
  { id: 'DEMO-STAFF', name: '客服小安', role: 'staff', active: true, notify: true },
  { id: 'DEMO-MANAGER', name: '示範主管', role: 'supervisor', active: true, notify: false },
  { id: 'DEMO-USER', name: '示範同事', role: 'user', active: true, notify: false },
];
const sha = (value) => createHash('sha256').update(value).digest();
const sign = (data, secret) => createHmac('sha256', secret).update(data).digest('base64');

export function verifyLine(raw, signature, secret) {
  return Boolean(secret && typeof signature === 'string' && timingSafeEqual(sha(signature), sha(sign(raw, secret))));
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function body(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= 262144) chunks.push(chunk);
  }
  if (size > 262144) throw new HttpError(413, '請求內容過長');
  return Buffer.concat(chunks);
}

function parse(raw) {
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw new HttpError(400, '需要有效的 JSON 物件');
  }
}

export function lineMessages(value) {
  const chunks = [];
  let chunk = '';
  for (const unit of value) {
    if (chunk.length + unit.length > 4700) {
      chunks.push(chunk);
      chunk = '';
      if (chunks.length === 4) {
        chunks.push('內容較長，請縮小查詢範圍。');
        return chunks.map((text) => ({ type: 'text', text }));
      }
    }
    chunk += unit;
  }
  if (chunk) chunks.push(chunk);
  return chunks.map((text) => ({ type: 'text', text }));
}

export function makeService({ store, readSource, demo = false, password, lineSecret, lineToken, allowCrossCase = false, fetcher = fetch }) {
  const sessions = new Map();
  const failures = new Map();
  let runningAlerts;

  function sessionId(req) {
    return (req.headers.cookie ?? '').match(/(?:^|;\s*)robot_session=([A-Fa-f0-9]{64})(?:;|$)/)?.[1];
  }

  function sessionCookie(id, age) {
    return `robot_session=${id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${demo ? '' : '; Secure'}`;
  }

  function requireSession(req) {
    const token = sessionId(req);
    if (token && (sessions.get(token) ?? 0) > Date.now()) return;
    if (token) sessions.delete(token);
    throw new HttpError(401, '請先登入後台');
  }

  async function sendLine(mode, target, text, retryKey) {
    const headers = { Authorization: 'Bearer ' + lineToken, 'Content-Type': 'application/json' };
    if (retryKey) headers['X-Line-Retry-Key'] = retryKey;
    const targetKey = mode === 'push' ? 'to' : 'replyToken';
    const response = await fetcher('https://api.line.me/v2/bot/message/' + mode, {
      method: 'POST', headers, signal: AbortSignal.timeout(4500),
      body: JSON.stringify({ [targetKey]: target, messages: lineMessages(text) }),
    });
    return response.ok || (retryKey && response.status === 409) ? 'sent'
      : (response.status >= 500 || response.status === 429 ? 'pending' : 'failed');
  }

  function runAlerts() {
    if (runningAlerts) return runningAlerts;
    runningAlerts = (async () => {
      const { cases } = await readSource();
      const now = Date.now();
      const summary = { ...store.stageAlerts(cases, now), sent: 0, pending: 0, failed: 0 };
      for (const item of store.pending()) {
        const user = store.user(item.user_id);
        let state = 'failed';
        if (user?.active && user.notify && user.role !== 'user' && now - item.created < 23 * 3600000) {
          if (demo) state = 'sent';
          else {
            try { state = await sendLine('push', item.user_id, item.text, item.id); }
            catch { state = 'pending'; }
          }
        }
        if (state !== 'pending') store.finishAlert(item.id, state);
        summary[state] += 1;
      }
      return summary;
    })().finally(() => { runningAlerts = undefined; });
    return runningAlerts;
  }

  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'");
    const json = (status, value) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(value));
    };
    try {
      const path = new URL(req.url, 'http://localhost').pathname;
      const method = req.method;
      const route = method + ' ' + path;
      if (method === 'GET' && ['/', '/admin.js', '/style.css'].includes(path)) {
        const [asset, mime] = path === '/' ? [page, 'text/html'] : path === '/admin.js' ? [ui, 'text/javascript'] : [styles, 'text/css'];
        res.writeHead(200, { 'Content-Type': mime + '; charset=utf-8' });
        res.end(asset);
        return;
      }
      if (route === 'GET /health') return json(200, { ok: true });
      if (route === 'POST /webhook/line') {
        const raw = await body(req);
        if (!lineToken || !verifyLine(raw, req.headers['x-line-signature'], lineSecret)) throw new HttpError(401, 'Invalid signature');
        const events = parse(raw).events;
        if (!Array.isArray(events)) throw new HttpError(400, 'Invalid events');
        const messages = events.filter((event) => event?.type === 'message' && event.message?.type === 'text' && typeof event.message.text === 'string' && event.replyToken);
        await Promise.all(messages.map(async (event) => {
          let reply;
          try {
            reply = event.source?.type === 'user'
              ? await answer(event.message.text, event.source.userId, { store, readSource, allowCrossCase })
              : '請在機器人的一對一聊天室查詢。';
          } catch {
            reply = '資料來源暫時無法讀取，請稍後再試。';
          }
          if (await sendLine('reply', event.replyToken, reply) !== 'sent') throw new HttpError(502, 'LINE 回覆失敗');
        }));
        return json(200, { ok: true });
      }
      if (!path.startsWith('/api/')) throw new HttpError(404, '找不到頁面');
      if (method !== 'GET' && String(req.headers['content-type'] ?? '').split(';')[0] !== 'application/json') {
        throw new HttpError(415, '請使用 application/json');
      }
      if (route === 'GET /api/mode') return json(200, { demo });
      if (route === 'POST /api/login') {
        const addr = req.socket.remoteAddress;
        const now = Date.now();
        for (const [key, value] of failures) if (value.until < now) failures.delete(key);
        const attempts = failures.get(addr) ?? { count: 0, until: now + 60000 };
        if (attempts.count >= 8) throw new HttpError(429, '登入嘗試過多，請稍後再試');
        const data = parse(await body(req));
        if (!demo && (typeof data.password !== 'string' || !timingSafeEqual(sha(data.password), sha(password)))) {
          failures.set(addr, { ...attempts, count: attempts.count + 1 });
          throw new HttpError(401, '密碼錯誤');
        }
        failures.delete(addr);
        for (const [key, expires] of sessions) if (expires <= now) sessions.delete(key);
        const existing = sessionId(req);
        if (existing) sessions.delete(existing);
        const id = randomBytes(32).toString('hex');
        sessions.set(id, now + 4 * 3600000);
        res.setHeader('Set-Cookie', sessionCookie(id, 4 * 3600));
        return json(200, { ok: true });
      }

      requireSession(req);
      const data = method === 'GET' ? {} : parse(await body(req));
      if (route === 'POST /api/logout') {
        sessions.delete(sessionId(req));
        res.setHeader('Set-Cookie', sessionCookie('', 0));
        return json(200, { ok: true });
      }
      if (route === 'GET /api/state') {
        return json(200, { users: store.users(), draft: store.draft(), published: store.published(), history: store.history() });
      }
      if (route === 'PUT /api/users' || route === 'DELETE /api/users') {
        const id = data.id;
        if (typeof id !== 'string' || !(demo ? /^(?:DEMO-[A-Z0-9-]+|U[a-f0-9]{32})$/i : /^U[a-f0-9]{32}$/i).test(id)) {
          throw new HttpError(400, '請輸入有效的 LINE ID');
        }
        if (method === 'DELETE') store.removeUser(id);
        else {
          const name = shortText(data.name, 80);
          if (!name || !roles.includes(data.role) || typeof data.active !== 'boolean' || typeof data.notify !== 'boolean') {
            throw new HttpError(400, '請確認姓名、角色與通知設定');
          }
          store.saveUser({ ...data, name });
        }
        return json(200, { ok: true });
      }
      if (route === 'PUT /api/draft' || route === 'POST /api/publish') {
        const date = isoDate(data.date);
        const text = shortText(data.body, 18000).split(/\r?\n/).map((line) => line.trim()).filter(Boolean).join('\n');
        if (!date || date !== data.date || !text) throw new HttpError(400, '請填寫公告日期與內容');
        const item = { date, body: text };
        if (method === 'PUT') store.saveDraft(item);
        else store.publish(item);
        return json(200, { ok: true });
      }
      if (route === 'POST /api/report' || route === 'PUT /api/report') {
        const { start, end } = data;
        const name = shortText(data.name, 80);
        if (!checkPeriod(start, end)) throw new HttpError(400, '請確認報表日期區間');
        if (method === 'PUT') {
          if (!name || !Array.isArray(data.fields) || data.fields.length !== 4 || data.fields.some((field) => typeof field !== 'string' || field.length > 300)) {
            throw new HttpError(400, '請填寫人員及四個補充欄位，每欄至多 300 字');
          }
          store.saveManual(name, start, end, data.fields);
          return json(200, { ok: true });
        }
        const { cases } = await readSource();
        return json(200, { text: reportText(name ? cases.filter((entry) => entry.assignee === name) : cases, start, end, name || '全體'),
          fields: name ? store.manual(name, start, end) : ['', '', '', ''] });
      }
      if (route === 'POST /api/check-alerts') return json(200, await runAlerts());
      if (demo && route === 'POST /api/demo') {
        if (typeof data.text !== 'string' || typeof data.id !== 'string') throw new HttpError(400, '請選擇身分並輸入指令');
        return json(200, { text: await answer(data.text, data.id, { store, readSource, allowCrossCase, now: () => new Date('2026-11-14T08:00:00+08:00') }) });
      }
      throw new HttpError(404, '找不到功能');
    } catch (error) {
      if (!(error instanceof HttpError)) console.error('處理失敗', error?.name ?? 'Error');
      json(error.status ?? 500, { error: error.status ? error.message : '暫時無法完成，請確認來源資料與設定' });
    }
  });
  return { server, runAlerts };
}

async function main() {
  const demo = process.argv.includes('--demo');
  const env = process.env;
  const host = demo ? '127.0.0.1' : env.HOST ?? '127.0.0.1';
  const port = Number(env.PORT ?? 3000);
  if (!demo && (!(env.ADMIN_PASSWORD?.length >= 16) || !env.LINE_CHANNEL_SECRET || !env.LINE_CHANNEL_ACCESS_TOKEN)) {
    throw new Error('請先在 .env 設定至少 16 字元的後台密碼、LINE Channel Secret 與 Access Token。');
  }
  const config = demo
    ? { kind: 'file', path: fileURLToPath(new URL('../examples/source.json', import.meta.url)) }
    : JSON.parse(await read(env.SOURCE_CONFIG ?? './company-source.json', 'utf8'));
  const readSource = sourceReader(config, env);
  await readSource();
  const store = openStore(demo ? ':memory:' : env.DB_PATH ?? './var/robot.sqlite');
  if (demo) demoPeople.forEach((person) => store.saveUser(person));
  const service = makeService({ store, readSource, demo, password: env.ADMIN_PASSWORD,
    lineSecret: demo ? undefined : env.LINE_CHANNEL_SECRET, lineToken: demo ? undefined : env.LINE_CHANNEL_ACCESS_TOKEN, allowCrossCase: env.STAFF_CAN_VIEW_OTHER_CASES === '1' });
  const seconds = Number(env.ALERT_INTERVAL_SECONDS ?? 0);
  if (!demo && Number.isFinite(seconds) && seconds > 0) {
    setInterval(() => service.runAlerts().catch(() => console.error('工單檢查失敗')), Math.max(seconds, 60) * 1000).unref();
  }
  service.server.listen(port, host, () => console.log(`客服助理 Robot ${demo ? '示範' : '服務'}已啟動 http://${host}:${port}`));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error('啟動失敗，請檢查環境變數與來源格式。', error?.code ?? error?.name);
    process.exitCode = 1;
  });
}
