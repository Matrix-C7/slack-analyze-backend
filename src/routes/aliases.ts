import type { FastifyInstance } from 'fastify';
import { Binary, type Document } from 'mongodb';
import { z } from 'zod';
import { audit, requireSuperAdmin } from '../auth.js';
import { col } from '../db/mongo.js';
import { aliasId, apiBase, invalidateAliases, newAvatarKey, type AliasKind } from '../services/aliases.js';
import { AVATAR_MAX_BYTES, avatarBody, looksLike } from './auth.js';

const kindParam = z.enum(['workspace', 'channel', 'user']);
const nameBody = z.object({ name: z.string().trim().max(200).nullable() });
const visibilityBody = z.object({ hidden: z.boolean() });
const targetsQuery = z.object({
  kind: kindParam,
  workspaceId: z.string().max(32).optional(),
  q: z.string().trim().max(200).optional(),
  /** renamed = only targets with a custom name or photo. */
  filter: z.enum(['all', 'renamed']).default('all'),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});

interface Params {
  kind: string;
  ws: string;
  id: string;
}

const lower = (s: unknown) => String(s ?? '').toLowerCase();
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Whether the workspace / conversation / person exists (only known targets can be renamed). */
async function targetExists(kind: AliasKind, ws: string, id: string): Promise<boolean> {
  if (kind === 'workspace') return id === ws && Boolean(await col.workspaces.findOne({ id: ws }, { projection: { _id: 1 } }));
  if (kind === 'channel') return Boolean(await col.channels.findOne({ workspace_id: ws, id }, { projection: { _id: 1 } }));
  const [u, a] = await Promise.all([
    col.slackUsers.findOne({ workspace_id: ws, id }, { projection: { _id: 1 } }),
    col.accounts.findOne({ workspace_id: ws, user_id: id }, { projection: { _id: 1 } }),
  ]);
  return Boolean(u || a);
}

/** Removes an alias document that no longer holds a name, a photo or a hidden-photo setting. */
async function dropIfEmpty(_id: string) {
  await col.aliases.deleteOne({ _id, name: null, avatar_key: null, avatar_hidden: { $ne: true } });
}

/**
 * Super-admin API for custom names and photos: Admin → Names & photos. Captured Slack data is never changed;
 * the aliases are applied when the dashboard / desktop app read it (services/aliases.ts).
 */
export async function aliasAdminRoutes(app: FastifyInstance) {
  app.addHook('onRequest', requireSuperAdmin);

  /** Everything that can be renamed, with its real name and current alias. Paged; renamed ones first. */
  app.get('/targets', async (req, reply) => {
    const q = targetsQuery.parse(req.query);
    if (q.kind !== 'workspace' && !q.workspaceId) return reply.code(400).send({ error: 'workspaceId is required' });
    const base = apiBase(req);
    const photo = (key: string | null | undefined) => (key ? `${base}/api/alias-avatars/${key}` : null);

    let rows: {
      kind: AliasKind;
      workspaceId: string;
      id: string;
      originalName: string | null;
      originalAvatarUrl: string | null;
      type?: string;
      isBot?: boolean;
      isAccount?: boolean;
      messageCount?: number;
    }[] = [];

    if (q.kind === 'workspace') {
      const ws = await col.workspaces.find({}).toArray();
      rows = ws.map((w) => ({ kind: 'workspace', workspaceId: w.id, id: w.id, originalName: w.name ?? null, originalAvatarUrl: w.icon_url ?? null }));
    } else if (q.kind === 'channel') {
      const [chans, counts] = await Promise.all([
        col.channels.find({ workspace_id: q.workspaceId }).toArray(),
        col.messages.aggregate([{ $match: { workspace_id: q.workspaceId } }, { $group: { _id: '$channel_id', n: { $sum: 1 } } }]).toArray(),
      ]);
      const n = new Map(counts.map((c) => [c._id, c.n]));
      rows = chans.map((c) => ({
        kind: 'channel',
        workspaceId: c.workspace_id,
        id: c.id,
        originalName: c.name ?? null,
        originalAvatarUrl: null,
        type: c.type ?? 'unknown',
        messageCount: n.get(c.id) ?? 0,
      }));
    } else {
      const [people, accounts, counts] = await Promise.all([
        col.slackUsers.find({ workspace_id: q.workspaceId }).toArray(),
        col.accounts.find({ workspace_id: q.workspaceId }).toArray(),
        col.messages.aggregate([{ $match: { workspace_id: q.workspaceId } }, { $group: { _id: '$user_id', n: { $sum: 1 }, name: { $max: '$user_name' } } }]).toArray(),
      ]);
      const n = new Map(counts.map((c) => [c._id, c]));
      const acc = new Map(accounts.map((a) => [a.user_id as string, a]));
      const seen = new Set<string>();
      for (const u of people) {
        seen.add(u.id);
        const a = acc.get(u.id);
        rows.push({
          kind: 'user',
          workspaceId: u.workspace_id,
          id: u.id,
          originalName: u.display_name ?? u.real_name ?? a?.display_name ?? n.get(u.id)?.name ?? null,
          originalAvatarUrl: u.avatar_url ?? a?.avatar_url ?? null,
          isBot: Boolean(u.is_bot),
          isAccount: Boolean(a),
          messageCount: n.get(u.id)?.n ?? 0,
        });
      }
      for (const a of accounts) {
        if (seen.has(a.user_id)) continue;
        rows.push({
          kind: 'user',
          workspaceId: a.workspace_id,
          id: a.user_id,
          originalName: a.display_name ?? n.get(a.user_id)?.name ?? null,
          originalAvatarUrl: a.avatar_url ?? null,
          isBot: false,
          isAccount: true,
          messageCount: n.get(a.user_id)?.n ?? 0,
        });
      }
    }

    const aliasDocs = await col.aliases
      .find({ kind: q.kind, ...(q.kind !== 'workspace' ? { workspace_id: q.workspaceId } : {}) }, { projection: { avatar: 0 } })
      .toArray();
    const aliasBy = new Map(aliasDocs.map((d) => [`${d.workspace_id}\u0000${d.target_id}`, d]));
    const needle = q.q?.toLowerCase();
    const out = rows
      .map((r) => {
        const a = aliasBy.get(`${r.workspaceId}\u0000${r.id}`);
        return {
          ...r,
          name: (a?.name as string | null) ?? null,
          avatarUrl: photo(a?.avatar_key),
          avatarHidden: a?.avatar_hidden === true,
          updatedAt: a?.updated_at ?? null,
        };
      })
      .filter((r) => q.filter === 'all' || r.name || r.avatarUrl || r.avatarHidden)
      .filter((r) => !needle || lower(r.originalName).includes(needle) || lower(r.name).includes(needle) || lower(r.id) === needle)
      .sort(
        (a, b) =>
          Number(!(a.name || a.avatarUrl || a.avatarHidden)) - Number(!(b.name || b.avatarUrl || b.avatarHidden)) ||
          (b.messageCount ?? 0) - (a.messageCount ?? 0) ||
          byText(lower(a.originalName ?? a.id), lower(b.originalName ?? b.id)),
      );
    return { total: out.length, rows: out.slice(q.offset, q.offset + q.limit) };
  });

  /** Set (or clear with null / "") the custom name. */
  app.put<{ Params: Params }>('/:kind/:ws/:id', async (req, reply) => {
    const kind = kindParam.parse(req.params.kind);
    const { ws, id } = req.params;
    const name = nameBody.parse(req.body).name || null;
    if (!(await targetExists(kind, ws, id))) return reply.code(404).send({ error: `${kind} not found` });
    const _id = aliasId(kind, ws, id);
    await col.aliases.updateOne(
      { _id },
      { $set: { name, updated_at: new Date(), updated_by: req.user!.id }, $setOnInsert: { kind, workspace_id: ws, target_id: id, avatar_key: null } },
      { upsert: true },
    );
    if (!name) await dropIfEmpty(_id);
    invalidateAliases();
    await audit(req, name ? 'alias.rename' : 'alias.rename_reset', `${kind}:${ws}/${id}`, { name });
    return { ok: true, name };
  });

  /** Upload a custom photo (people) or logo (workspaces): { type, data } with data = base64. Max 512 KB. */
  app.put<{ Params: Params }>('/:kind/:ws/:id/avatar', async (req, reply) => {
    const kind = kindParam.parse(req.params.kind);
    if (kind === 'channel') return reply.code(400).send({ error: 'conversations have no photo' });
    const { ws, id } = req.params;
    const body = avatarBody.parse(req.body);
    const bytes = Buffer.from(body.data, 'base64');
    if (bytes.length === 0 || bytes.length > AVATAR_MAX_BYTES) return reply.code(413).send({ error: 'photo must be 512 KB or smaller' });
    if (!looksLike(bytes, body.type)) return reply.code(400).send({ error: 'not a PNG, JPEG or WebP image' });
    if (!(await targetExists(kind, ws, id))) return reply.code(404).send({ error: `${kind} not found` });
    const key = newAvatarKey();
    await col.aliases.updateOne(
      { _id: aliasId(kind, ws, id) },
      {
        $set: { avatar: new Binary(bytes), avatar_type: body.type, avatar_key: key, updated_at: new Date(), updated_by: req.user!.id },
        $setOnInsert: { kind, workspace_id: ws, target_id: id, name: null },
      },
      { upsert: true },
    );
    invalidateAliases();
    await audit(req, 'alias.avatar', `${kind}:${ws}/${id}`);
    return { ok: true, avatarUrl: `${apiBase(req)}/api/alias-avatars/${key}` };
  });

  /** Show or hide a person's photo: hidden = initials for everyone (neither the real nor a custom photo). */
  app.put<{ Params: Params }>('/:kind/:ws/:id/avatar-visibility', async (req, reply) => {
    const kind = kindParam.parse(req.params.kind);
    if (kind !== 'user') return reply.code(400).send({ error: 'only people have a photo to hide' });
    const { ws, id } = req.params;
    const { hidden } = visibilityBody.parse(req.body);
    if (!(await targetExists(kind, ws, id))) return reply.code(404).send({ error: `${kind} not found` });
    const _id = aliasId(kind, ws, id);
    await col.aliases.updateOne(
      { _id },
      {
        $set: { avatar_hidden: hidden, updated_at: new Date(), updated_by: req.user!.id },
        $setOnInsert: { kind, workspace_id: ws, target_id: id, name: null, avatar_key: null },
      },
      { upsert: true },
    );
    if (!hidden) await dropIfEmpty(_id);
    invalidateAliases();
    await audit(req, hidden ? 'alias.avatar_hide' : 'alias.avatar_show', `${kind}:${ws}/${id}`);
    return { ok: true, hidden };
  });

  /** Back to the real Slack photo / logo. */
  app.delete<{ Params: Params }>('/:kind/:ws/:id/avatar', async (req) => {
    const kind = kindParam.parse(req.params.kind);
    const _id = aliasId(kind, req.params.ws, req.params.id);
    await col.aliases.updateOne({ _id }, { $set: { avatar: null, avatar_type: null, avatar_key: null, updated_at: new Date() } });
    await dropIfEmpty(_id);
    invalidateAliases();
    await audit(req, 'alias.avatar_reset', `${kind}:${req.params.ws}/${req.params.id}`);
    return { ok: true };
  });

  /** Back to the real name and photo. */
  app.delete<{ Params: Params }>('/:kind/:ws/:id', async (req) => {
    const kind = kindParam.parse(req.params.kind);
    await col.aliases.deleteOne({ _id: aliasId(kind, req.params.ws, req.params.id) });
    invalidateAliases();
    await audit(req, 'alias.reset', `${kind}:${req.params.ws}/${req.params.id}`);
    return { ok: true };
  });
}

/**
 * Custom photos, by their random key (a new key on every upload). Served without login so <img> tags and the
 * desktop app load them like Slack photos; the key can't be guessed, and the photo is the stand-in, not the real one.
 */
export async function aliasAvatarRoutes(app: FastifyInstance) {
  app.get<{ Params: { key: string } }>('/:key', async (req, reply) => {
    const key = req.params.key;
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(key)) return reply.code(404).send({ error: 'no photo' });
    const d: Document | null = await col.aliases.findOne({ avatar_key: key }, { projection: { avatar: 1, avatar_type: 1 } });
    if (!d?.avatar) return reply.code(404).send({ error: 'no photo' });
    const bytes: Buffer = d.avatar instanceof Binary ? Buffer.from(d.avatar.buffer) : Buffer.from(d.avatar);
    return reply
      .header('Content-Type', d.avatar_type ?? 'image/png')
      .header('Cache-Control', 'public, max-age=31536000, immutable')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cross-Origin-Resource-Policy', 'cross-origin')
      .send(bytes);
  });
}
