import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

export function openStore(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, active INTEGER NOT NULL, notify INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS draft (id INTEGER PRIMARY KEY CHECK(id = 1), date TEXT NOT NULL, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS announcements (id INTEGER PRIMARY KEY, date TEXT NOT NULL, body TEXT NOT NULL, published_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS manual_fields (name TEXT NOT NULL, start TEXT NOT NULL, end TEXT NOT NULL, fields TEXT NOT NULL, PRIMARY KEY(name, start, end));
    CREATE TABLE IF NOT EXISTS alert_baseline (id INTEGER PRIMARY KEY CHECK(id = 1), cases TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS alert_outbox (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, text TEXT NOT NULL, created INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending'
    );
  `);

  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  return {
    close: () => db.close(),
    user: (id) => db.prepare('SELECT * FROM users WHERE id = ?').get(id ?? ''),
    users: () => db.prepare('SELECT * FROM users ORDER BY name, id').all(),
    saveUser({ id, name, role, active, notify }) {
      db.prepare(`INSERT INTO users VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name, role=excluded.role, active=excluded.active, notify=excluded.notify`)
        .run(id, name, role, Number(active), Number(notify));
    },
    removeUser: (id) => db.prepare('DELETE FROM users WHERE id = ?').run(id),
    draft: () => db.prepare('SELECT date, body FROM draft WHERE id = 1').get() ?? null,
    saveDraft({ date, body }) {
      db.prepare(`INSERT INTO draft VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET date=excluded.date, body=excluded.body`).run(date, body);
    },
    published: () => db.prepare('SELECT * FROM announcements ORDER BY id DESC LIMIT 1').get() ?? null,
    history: () => db.prepare('SELECT id, date, published_at FROM announcements ORDER BY id DESC LIMIT 20').all(),
    publish({ date, body }) {
      transaction(() => {
        db.prepare('INSERT INTO announcements (date, body, published_at) VALUES (?, ?, ?)').run(date, body, new Date().toISOString());
        db.prepare('DELETE FROM draft WHERE id = 1').run();
      });
    },
    saveManual(name, start, end, fields) {
      db.prepare(`INSERT INTO manual_fields VALUES (?, ?, ?, ?) ON CONFLICT(name, start, end) DO UPDATE SET fields=excluded.fields`)
        .run(name, start, end, JSON.stringify(fields));
    },
    manual(name, start, end) {
      const row = db.prepare('SELECT fields FROM manual_fields WHERE name = ? AND start = ? AND end = ?').get(name, start, end);
      return row ? JSON.parse(row.fields) : ['', '', '', ''];
    },
    stageAlerts(cases, now) {
      return transaction(() => {
        const row = db.prepare('SELECT cases FROM alert_baseline WHERE id = 1').get();
        const before = new Map(row ? JSON.parse(row.cases) : []);
        const after = new Map(cases.map((entry) => [JSON.stringify([entry.type, entry.id]), [entry.assignee, entry.status, entry.updatedAt]]));
        const subscribers = db.prepare("SELECT id, name FROM users WHERE active = 1 AND notify = 1 AND role <> 'user'").all();
        const queues = new Map();
        for (const entry of cases) {
          const key = JSON.stringify([entry.type, entry.id]);
          if (!row || JSON.stringify(before.get(key)) === JSON.stringify(after.get(key))) continue;
          for (const user of subscribers) {
            if (user.name !== entry.assignee) continue;
            const messages = queues.get(user.id) ?? [];
            messages.push(`${before.has(key) ? '工單異動' : '新工單'}｜${entry.id}｜${entry.status}`);
            queues.set(user.id, messages);
          }
        }
        const insert = db.prepare('INSERT INTO alert_outbox (id, user_id, text, created) VALUES (?, ?, ?, ?)');
        for (const [id, messages] of queues) {
          for (let start = 0; start < messages.length; start += 15) {
            insert.run(randomUUID(), id, messages.slice(start, start + 15).join('\n'), now);
          }
        }
        db.prepare('INSERT INTO alert_baseline VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET cases=excluded.cases')
          .run(JSON.stringify([...after]));
        return { seeded: !row, recipients: queues.size };
      });
    },
    pending: () => db.prepare("SELECT * FROM alert_outbox WHERE state = 'pending' ORDER BY created LIMIT 50").all(),
    finishAlert: (id, state) => db.prepare('UPDATE alert_outbox SET state = ? WHERE id = ?').run(state, id),
  };
}
