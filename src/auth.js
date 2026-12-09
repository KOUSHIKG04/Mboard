// Single-admin password auth with in-memory sessions.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const SESSION_TTL_MS = 12 * 3600_000;
const MAX_FAILS = 5;
const LOCK_MS = 10 * 60_000;
export const COOKIE = 'mb_admin';

function hashPassword(password, salt = crypto.randomBytes(16)) {
  const hash = crypto.scryptSync(password, salt, 64);
  return { salt: salt.toString('base64'), hash: hash.toString('base64') };
}

export function validatePassword(pw) {
  if (typeof pw !== 'string' || pw.length < 10) throw new Error('Password must be at least 10 characters');
  if (pw.length > 200) throw new Error('Password is too long');
}

export class AdminAuth {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'admin.json');
    this.initialFile = path.join(dir, 'ADMIN_INITIAL_PASSWORD.txt');
    this.record = null;
    this.sessions = new Map(); // token -> { expires }
    this.fails = new Map(); // ip -> { count, first, lockedUntil }
  }

  /**
   * Load the password hash. On first run, use ADMIN_PASSWORD if set, otherwise
   * generate one and write it to ADMIN_INITIAL_PASSWORD.txt (deleted once changed).
   * Returns the generated password, if any, so the server can print it.
   */
  async init() {
    try {
      this.record = JSON.parse(await fs.readFile(this.file, 'utf8'));
      return null;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    const fromEnv = process.env.ADMIN_PASSWORD;
    const password = fromEnv || crypto.randomBytes(12).toString('base64url');
    if (fromEnv) validatePassword(fromEnv);
    await this._save(password);
    if (!fromEnv) {
      await fs.writeFile(this.initialFile, `${password}\n`, { mode: 0o600 });
      return password;
    }
    return null;
  }

  async _save(password) {
    this.record = { ...hashPassword(password), updatedAt: new Date().toISOString() };
    await fs.mkdir(this.dir, { recursive: true });
    await fs.writeFile(this.file, JSON.stringify(this.record, null, 2), { mode: 0o600 });
  }

  verify(password) {
    if (!this.record || typeof password !== 'string') return false;
    const expected = Buffer.from(this.record.hash, 'base64');
    const actual = crypto.scryptSync(password, Buffer.from(this.record.salt, 'base64'), 64);
    return crypto.timingSafeEqual(expected, actual);
  }

  /** Returns seconds the IP must wait, or 0. */
  lockedFor(ip) {
    const f = this.fails.get(ip);
    if (!f?.lockedUntil) return 0;
    const left = f.lockedUntil - Date.now();
    if (left <= 0) {
      this.fails.delete(ip);
      return 0;
    }
    return Math.ceil(left / 1000);
  }

  login(ip, password) {
    const wait = this.lockedFor(ip);
    if (wait) return { ok: false, error: `Too many attempts. Try again in ${Math.ceil(wait / 60)} min.`, status: 429 };
    if (!this.verify(password)) {
      const f = this.fails.get(ip) ?? { count: 0, first: Date.now() };
      if (Date.now() - f.first > LOCK_MS) Object.assign(f, { count: 0, first: Date.now() });
      f.count++;
      if (f.count >= MAX_FAILS) f.lockedUntil = Date.now() + LOCK_MS;
      this.fails.set(ip, f);
      return { ok: false, error: 'Wrong password', status: 401 };
    }
    this.fails.delete(ip);
    const token = crypto.randomBytes(32).toString('base64url');
    this.sessions.set(token, { expires: Date.now() + SESSION_TTL_MS });
    return { ok: true, token, maxAge: SESSION_TTL_MS / 1000 };
  }

  check(token) {
    const s = token && this.sessions.get(token);
    if (!s) return false;
    if (s.expires < Date.now()) {
      this.sessions.delete(token);
      return false;
    }
    return true;
  }

  logout(token) {
    this.sessions.delete(token);
  }

  async changePassword(current, next) {
    if (!this.verify(current)) throw Object.assign(new Error('Current password is wrong'), { status: 403 });
    validatePassword(next);
    await this._save(next);
    this.sessions.clear(); // sign out everywhere
    await fs.rm(this.initialFile, { force: true });
  }

  /** Used by the reset script. */
  async setPassword(next) {
    validatePassword(next);
    await this._save(next);
    await fs.rm(this.initialFile, { force: true });
  }
}

export function readCookie(req, name) {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}
