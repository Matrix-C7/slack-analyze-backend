import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { Binary, type Document } from 'mongodb';
import { z } from 'zod';
import { audit, createSession, destroySession, hashPassword, loadUser, publicUser, requireUser, toSessionUser, verifyPassword } from '../auth.js';
import { col, isDuplicateKey, nextId } from '../db/mongo.js';
import { accountThrottle, ipThrottle, type Throttle, waitText } from '../services/loginThrottle.js';

export const passwordSchema = z.string().min(8, 'at least 8 characters').max(200);
const emailSchema = z.string().trim().toLowerCase().email().max(200);

const loginBody = z.object({ email: emailSchema, password: z.string().min(1).max(200) });
const setupBody = z.object({ email: emailSchema, name: z.string().trim().max(200).optional(), password: passwordSchema });
const passwordBody = z.object({ currentPassword: z.string().min(1), newPassword: passwordSchema });

export const AVATAR_MAX_BYTES = 512 * 1024;
export const avatarBody = z.object({
  type: z.enum(['image/png', 'image/jpeg', 'image/webp']),
  data: z.string().min(1).max(Math.ceil((AVATAR_MAX_BYTES * 4) / 3) + 8),
});

/** Checks the file signature matches the declared type. */
export function looksLike(b: Buffer, type: string): boolean {
  if (type === 'image/png') return b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (type === 'image/jpeg') return b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  if (type === 'image/webp') return b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP';
  return false;
}


/**
 * Checked instead of a real hash when the email doesn't exist (or the account is off), so the answer takes as long
 * either way and doesn't reveal which emails have an account.
 */
const dummyHash = hashPassword(crypto.randomBytes(24).toString('hex'));

function tooMany(reply: FastifyReply, waitMs: number, what: string) {
  reply.header('Retry-After', String(Math.ceil(waitMs / 1000)));
  return reply.code(429).send({ error: `Too many ${what}. Try again in ${waitText(waitMs)}.` });
}

/**
 * Reserves one password check under every key, or returns the longest wait. All or nothing: a refused key gives the
 * other reservations back.
 */
function reserve(keys: [Throttle, string][]): number {
  const taken: [Throttle, string][] = [];
  for (const [t, k] of keys) {
    const wait = t.begin(k);
    if (wait > 0) {
      for (const [t2, k2] of taken) t2.release(k2);
      return wait;
    }
    taken.push([t, k]);
  }
  return 0;
}

/** Login / logout / first-run setup for the dashboard. */
export async function authRoutes(app: FastifyInstance) {
  /** Tells the login page whether to show "create the first admin" instead of "sign in". */
  app.get('/status', async () => {
    return { needsSetup: !(await col.appUsers.findOne({}, { projection: { _id: 1 } })) };
  });

  /** Creates the first admin. Only works while there are no users at all. */
  app.post('/setup', async (req, reply) => {
    const body = setupBody.parse(req.body);
    const hash = await hashPassword(body.password);
    // Only while there are no users at all. Two racing setups: the unique email index or the re-check stops the second.
    if (await col.appUsers.findOne({})) return reply.code(409).send({ error: 'setup already done' });
    const now = new Date();
    const doc = {
      id: await nextId('app_users'),
      email: body.email,
      name: body.name || null,
      password_hash: hash,
      role: 'super_admin',
      is_active: true,
      last_login_at: null,
      all_workspaces: true,
      all_accounts: true,
      workspace_ids: [],
      account_grants: [],
      created_at: now,
      updated_at: now,
    };
    try {
      await col.appUsers.insertOne(doc);
    } catch (err) {
      if (isDuplicateKey(err)) return reply.code(409).send({ error: 'setup already done' });
      throw err;
    }
    if ((await col.appUsers.countDocuments({})) > 1) {
      await col.appUsers.deleteOne({ id: doc.id });
      return reply.code(409).send({ error: 'setup already done' });
    }
    req.user = toSessionUser(doc);
    await audit(req, 'auth.setup', String(doc.id));
    await createSession(req, reply, doc.id);
    return { ok: true };
  });

  app.post('/login', async (req, reply) => {
    const body = loginBody.parse(req.body);
    const ipKey = `ip:${req.ip}`;
    const accountKey = `login:${body.email}`;
    const wait = reserve([[ipThrottle, ipKey], [accountThrottle, accountKey]]);
    if (wait > 0) return tooMany(reply, wait, 'failed sign-in attempts');

    let ok = false;
    let u: Document | null = null;
    try {
      u = await col.appUsers.findOne({ email: body.email });
      const usable = !!u && u.is_active === true && typeof u.password_hash === 'string';
      // Same work whether or not the account exists (no timing hint about which emails are registered).
      const passwordOk = await verifyPassword(body.password, usable ? String(u!.password_hash) : await dummyHash);
      ok = usable && passwordOk;
    } catch (err) {
      ipThrottle.release(ipKey);
      accountThrottle.release(accountKey);
      throw err;
    }
    if (!ok) {
      ipThrottle.failed(ipKey);
      if (accountThrottle.failed(accountKey)) await audit(req, 'auth.login_locked', body.email, { ip: req.ip });
      return reply.code(401).send({ error: 'wrong email or password' });
    }
    ipThrottle.succeeded(ipKey, false); // other people behind the same IP keep their count
    accountThrottle.succeeded(accountKey);
    req.user = toSessionUser(u!);
    await createSession(req, reply, Number(u!.id));
    await audit(req, 'auth.login', String(u!.id));
    return { ok: true };
  });

  app.post('/logout', async (req, reply) => {
    await destroySession(req, reply);
    return { ok: true };
  });

  app.get('/me', async (req, reply) => {
    const user = await loadUser(req);
    if (!user) return reply.code(401).send({ error: 'login required' });
    return publicUser(user);
  });

  app.post('/password', { onRequest: requireUser }, async (req, reply) => {
    const body = passwordBody.parse(req.body);
    // A stolen session must not be able to guess the current password and take the account over.
    const ipKey = `ip:${req.ip}`;
    const userKey = `password:${req.user!.id}`;
    const wait = reserve([[ipThrottle, ipKey], [accountThrottle, userKey]]);
    if (wait > 0) return tooMany(reply, wait, 'wrong current passwords');
    let ok = false;
    try {
      const u = await col.appUsers.findOne({ id: req.user!.id });
      ok = !!u && (await verifyPassword(body.currentPassword, String(u.password_hash)));
    } catch (err) {
      ipThrottle.release(ipKey);
      accountThrottle.release(userKey);
      throw err;
    }
    if (!ok) {
      ipThrottle.failed(ipKey);
      if (accountThrottle.failed(userKey)) await audit(req, 'auth.password_locked', String(req.user!.id), { ip: req.ip });
      return reply.code(400).send({ error: 'current password is wrong' });
    }
    ipThrottle.succeeded(ipKey, false);
    accountThrottle.succeeded(userKey);
    await col.appUsers.updateOne({ id: req.user!.id }, { $set: { password_hash: await hashPassword(body.newPassword), updated_at: new Date() } });
    await audit(req, 'auth.password_change', String(req.user!.id));
    return { ok: true };
  });

  // ---------- profile photo ----------

  /** Upload / replace the signed-in user's photo: { type, data } with data = base64 (no data: prefix). Max 512 KB. */
  app.put('/avatar', { onRequest: requireUser }, async (req, reply) => {
    const body = avatarBody.parse(req.body);
    const bytes = Buffer.from(body.data, 'base64');
    if (bytes.length === 0 || bytes.length > AVATAR_MAX_BYTES) return reply.code(413).send({ error: 'photo must be 512 KB or smaller' });
    if (!looksLike(bytes, body.type)) return reply.code(400).send({ error: 'not a PNG, JPEG or WebP image' });
    const now = new Date();
    await col.appUsers.updateOne(
      { id: req.user!.id },
      { $set: { avatar: new Binary(bytes), avatar_type: body.type, avatar_updated_at: now, updated_at: now } },
    );
    await audit(req, 'auth.avatar_change', String(req.user!.id));
    return { ok: true, avatarVersion: now.getTime() };
  });

  /** Remove the signed-in user's photo (back to initials). */
  app.delete('/avatar', { onRequest: requireUser }, async (req) => {
    await col.appUsers.updateOne(
      { id: req.user!.id },
      { $unset: { avatar: '', avatar_type: '', avatar_updated_at: '' }, $set: { updated_at: new Date() } },
    );
    await audit(req, 'auth.avatar_remove', String(req.user!.id));
    return { ok: true };
  });

  /** A dashboard user's photo (any signed-in user may see it). Add ?v=<avatarVersion> to the URL; responses are cached. */
  app.get('/avatar/:id', { onRequest: requireUser }, async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    if (!Number.isInteger(id)) return reply.code(400).send({ error: 'bad id' });
    const u = await col.appUsers.findOne({ id }, { projection: { avatar: 1, avatar_type: 1 } });
    if (!u?.avatar) return reply.code(404).send({ error: 'no photo' });
    const bytes: Buffer = u.avatar instanceof Binary ? Buffer.from(u.avatar.buffer) : Buffer.from(u.avatar);
    return reply
      .header('Content-Type', u.avatar_type ?? 'image/png')
      .header('Cache-Control', 'private, max-age=86400')
      .send(bytes);
  });
}

