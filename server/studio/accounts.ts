import { BRAND } from '../../shared/brand.ts';
import copy from '../../shared/studio-zh.json' with { type: 'json' };
import { randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { mkdir, writeFile, rm, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type Account = { id: string; name: string; owner: number; enabled: number };
type RecordRow = Account & { salt: string; hash: Uint8Array };
export const sessionSeconds = 12 * 3600;
const token = () => randomBytes(32).toString('base64url');
const derive = (password: string, salt: string) => new Promise<Buffer>((resolve, reject) =>
  scrypt(password, salt, 64, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 },
    (err, key) => err ? reject(err) : resolve(key)));
export const validPassword = (value: string) => value.length >= 12 && value.length <= 128 && !!value.trim();

export async function openAccounts(dir: string) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const dbPath = join(dir, 'accounts.sqlite');
  const db = new DatabaseSync(dbPath);
  await chmod(dbPath, 0o600);
  db.exec(`CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY, name TEXT UNIQUE COLLATE NOCASE NOT NULL, salt TEXT NOT NULL,
    hash BLOB NOT NULL, owner INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1
  )`);
  const initial = join(dir, copy.filename);
  async function add(name: string, password: string, owner = false) {
    if (!/^[\p{L}\p{N}_.-]{2,40}$/u.test(name) || !validPassword(password)) return false;
    const salt = token();
    const hash = await derive(password, salt);
    return !!db.prepare('INSERT OR IGNORE INTO users(id,name,salt,hash,owner) VALUES(?,?,?,?,?)')
      .run(randomUUID(), name, salt, hash, Number(owner)).changes;
  }
  if (!db.prepare('SELECT id FROM users WHERE owner=1').get()) {
    const password = randomBytes(18).toString('base64url');
    const note = [BRAND.displayName + ' ' + copy.owner, copy.account + ' admin', copy.initial + ' ' + password, copy.remove, ''];
    await writeFile(initial, note.join('\n'), { flag: 'wx', mode: 0o600 });
    if (!await add('admin', password, true)) throw new Error('Unable to initialize studio owner');
  }
  const sessions = new Map<string, { id: string; until: number; streams: Set<AbortController> }>();
  const read = (id: string) => db.prepare('SELECT id,name,owner,enabled FROM users WHERE id=?').get(id) as Account | undefined;
  function logout(key: string) {
    const session = sessions.get(key);
    sessions.delete(key);
    session?.streams.forEach(controller => controller.abort());
  }
  function revoke(id: string) {
    for (const [key, session] of sessions) if (session.id === id) logout(key);
  }
  const prune = setInterval(() => {
    for (const [key, session] of sessions) if (session.until <= Date.now()) logout(key);
  }, 30_000).unref();
  let pending = 0;
  const attempts = new Map<string, number[]>();
  async function verify(name: string, password: string) {
    const row = db.prepare('SELECT * FROM users WHERE name=?').get(name) as RecordRow | undefined;
    const result = await derive(password, row?.salt ?? token());
    if (row?.enabled && timingSafeEqual(row.hash, result) &&
        db.prepare('SELECT id FROM users WHERE id=? AND salt=? AND enabled=1').get(row.id, row.salt)) return row.id;
  }
  return {
    async login(name: string, password: string, address: string) {
      const now = Date.now();
      const recent = (attempts.get(address) ?? []).filter(t => now - t < 60_000);
      if (pending >= 3 || recent.length >= 12 || password.length > 128 || name.length > 40) return;
      recent.push(now);
      attempts.set(address, recent);
      pending++;
      try {
        const id = await verify(name, password);
        if (!id) return;
        attempts.delete(address);
        const key = token();
        sessions.set(key, { id, until: Date.now() + sessionSeconds * 1000, streams: new Set() });
        return key;
      } finally { pending--; }
    },
    readSession(key: string) {
      const session = sessions.get(key);
      if (!session || session.until <= Date.now()) { logout(key); return; }
      const account = read(session.id);
      if (account?.enabled) return { account, streams: session.streams };
    },
    logout,
    list: () => db.prepare('SELECT id,name,owner,enabled FROM users ORDER BY rowid').all() as Account[],
    addMember: (name: string, password: string) => add(name, password),
    setEnabled(id: string, enabled: boolean) {
      const changed = db.prepare('UPDATE users SET enabled=? WHERE id=? AND owner=0').run(Number(enabled), id).changes;
      if (changed) revoke(id);
      return !!changed;
    },
    async password(actor: Account, id: string, current: string, password: string) {
      if (!validPassword(password)) return false;
      const target = read(id);
      if (!target) return false;
      if (actor.id === id) {
        if (await verify(actor.name, current) !== id) return false;
      } else if (!actor.owner || target.owner) return false;
      const salt = token();
      const hash = await derive(password, salt);
      db.prepare('UPDATE users SET salt=?,hash=? WHERE id=?').run(salt, hash, id);
      revoke(id);
      if (target.owner) await rm(initial, { force: true });
      return true;
    },
    close() {
      clearInterval(prune);
      for (const key of sessions.keys()) logout(key);
      db.close();
    },
  };
}
