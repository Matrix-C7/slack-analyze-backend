import crypto from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { Document } from 'mongodb';
import { isSuperAdmin } from '../auth.js';
import { config } from '../config.js';
import { col } from '../db/mongo.js';

/**
 * Custom names and photos set by a super admin, so the dashboard and desktop app never have to show the real
 * Slack workspace, channel and people names. Captured data is never changed: aliases live in their own collection
 * (`aliases`) and are swapped in when responses are built. Only super admins also get the real name
 * (`originalName` fields) to show as a tooltip.
 *
 * Document: { _id: 'kind:ws:id', kind, workspace_id, target_id, name, avatar, avatar_type, avatar_key, avatar_hidden, updated_at }
 */
export type AliasKind = 'workspace' | 'channel' | 'user';

export interface Alias {
  name: string | null;
  /** Random key of the uploaded photo / logo (changes on every upload, so it also busts caches). */
  avatarKey: string | null;
  /** Photo switched off by a super admin: initials everywhere, neither the real nor a custom photo. */
  avatarHidden: boolean;
}

interface AliasIndex {
  workspaces: Map<string, Alias>;
  channels: Map<string, Alias>;
  users: Map<string, Alias>;
  /** Per workspace: lower-cased real names of renamed people → their alias (DMs are named after people). */
  userByName: Map<string, Map<string, string>>;
  /** Every alias with a name, for search. */
  named: { kind: AliasKind; workspaceId: string; id: string; name: string }[];
}

const k = (ws: string, id: string) => `${ws}\u0000${id}`;
export const aliasId = (kind: AliasKind, ws: string, id: string) => `${kind}:${ws}:${id}`;

// Several API instances may run; a short lifetime keeps them in step, and local writes invalidate at once.
const TTL_MS = 15_000;
let cache: { at: number; index: Promise<AliasIndex> } | null = null;

export function invalidateAliases(): void {
  cache = null;
}

async function build(): Promise<AliasIndex> {
  const docs = await col.aliases.find({}, { projection: { avatar: 0 } }).toArray();
  const index: AliasIndex = { workspaces: new Map(), channels: new Map(), users: new Map(), userByName: new Map(), named: [] };
  for (const d of docs) {
    const a: Alias = { name: d.name || null, avatarKey: d.avatar_key || null, avatarHidden: d.avatar_hidden === true };
    if (!a.name && !a.avatarKey && !a.avatarHidden) continue;
    if (d.kind === 'workspace') index.workspaces.set(d.workspace_id, a);
    else if (d.kind === 'channel') index.channels.set(k(d.workspace_id, d.target_id), a);
    else if (d.kind === 'user') index.users.set(k(d.workspace_id, d.target_id), a);
    if (a.name) index.named.push({ kind: d.kind, workspaceId: d.workspace_id, id: d.target_id, name: a.name });
  }
  // Real names of renamed people, so DM / group DM names ("Kamil, renato") can be renamed part by part.
  const renamed = docs.filter((d) => d.kind === 'user' && d.name);
  if (renamed.length) {
    const pairs = renamed.map((d) => ({ workspace_id: d.workspace_id, id: d.target_id }));
    const [people, accounts] = await Promise.all([
      col.slackUsers.find({ $or: pairs }, { projection: { workspace_id: 1, id: 1, display_name: 1, real_name: 1 } }).toArray(),
      col.accounts.find({ $or: pairs.map((p) => ({ workspace_id: p.workspace_id, user_id: p.id })) }, { projection: { workspace_id: 1, user_id: 1, display_name: 1 } }).toArray(),
    ]);
    const add = (ws: string, id: string, ...names: unknown[]) => {
      const alias = index.users.get(k(ws, id))?.name;
      if (!alias) return;
      const m = index.userByName.get(ws) ?? new Map<string, string>();
      for (const n of names) if (typeof n === 'string' && n.trim()) m.set(n.trim().toLowerCase(), alias);
      index.userByName.set(ws, m);
    };
    for (const p of people) add(p.workspace_id, p.id, p.display_name, p.real_name);
    for (const a of accounts) add(a.workspace_id, a.user_id, a.display_name);
  }
  return index;
}

async function loadAliases(): Promise<AliasIndex> {
  if (!cache || Date.now() - cache.at > TTL_MS) {
    const index = build();
    cache = { at: Date.now(), index };
    index.catch(() => {
      if (cache?.index === index) cache = null;
    });
  }
  return cache.index;
}

/** Public base URL of this API, for photo links the clients load directly. */
export function apiBase(req: FastifyRequest): string {
  if (config.publicUrl) return config.publicUrl;
  return `${req.protocol}://${req.host}`;
}

export const newAvatarKey = () => crypto.randomBytes(18).toString('base64url');

/**
 * Applies aliases while building one response. Every method returns the name to show; when `withOriginal` is on
 * (super admins) and the name was changed, the real name comes back too, for the tooltip.
 */
export class Namer {
  constructor(
    private readonly a: AliasIndex,
    private readonly base: string,
    readonly withOriginal: boolean,
  ) {}

  private avatarUrl(alias: Alias | undefined): string | null {
    return alias?.avatarKey ? `${this.base}/api/alias-avatars/${alias.avatarKey}` : null;
  }

  /** The real name, only for super admins and only when an alias replaced it. */
  private original(shown: string | null, real: string | null | undefined): string | undefined {
    return this.withOriginal && real != null && shown !== real ? real : undefined;
  }

  workspaceName(wsId: string, real: string | null | undefined): string | null {
    return this.a.workspaces.get(wsId)?.name ?? real ?? null;
  }
  workspaceOriginal(wsId: string, real: string | null | undefined): string | undefined {
    return this.original(this.workspaceName(wsId, real), real);
  }
  /** Custom logo; a renamed workspace without one shows no logo (initials), since the real logo gives it away. */
  workspaceIcon(wsId: string, real: string | null | undefined): string | null {
    const a = this.a.workspaces.get(wsId);
    return this.avatarUrl(a) ?? (a?.name ? null : (real ?? null));
  }
  /** The Slack domain (acme.slack.com) gives the real name away: hidden once renamed, except for super admins. */
  workspaceDomain(wsId: string, real: string | null | undefined): string | null {
    return this.a.workspaces.get(wsId)?.name && !this.withOriginal ? null : (real ?? null);
  }

  /**
   * A conversation's name. A DM / group DM without its own alias is named after its people, so each renamed
   * person in "Kamil, renato" is replaced by their alias.
   */
  channelName(wsId: string, chId: string, type: string | null | undefined, real: string | null | undefined): string {
    const alias = this.a.channels.get(k(wsId, chId))?.name;
    if (alias) return alias;
    const name = real ?? chId;
    if (type !== 'dm' && type !== 'group_dm') return name;
    const byName = this.a.userByName.get(wsId);
    if (!byName?.size) return name;
    return name
      .split(',')
      .map((part) => byName.get(part.trim().toLowerCase()) ?? part.trim())
      .join(', ');
  }
  channelOriginal(wsId: string, chId: string, type: string | null | undefined, real: string | null | undefined): string | undefined {
    return this.original(this.channelName(wsId, chId, type, real), real ?? chId);
  }
  /** Person name inside a DM name (peers): the alias of whoever is called `real` in that workspace. */
  personByName(wsId: string, real: string): string {
    return this.a.userByName.get(wsId)?.get(real.trim().toLowerCase()) ?? real;
  }

  userName(wsId: string, userId: string | null | undefined, real: string | null | undefined): string | null {
    return (userId ? this.a.users.get(k(wsId, userId))?.name : null) ?? real ?? null;
  }
  userOriginal(wsId: string, userId: string | null | undefined, real: string | null | undefined): string | undefined {
    return this.original(this.userName(wsId, userId, real), real);
  }
  /**
   * Custom photo; a renamed person without one shows initials, since the real Slack photo gives them away.
   * A hidden photo always shows initials.
   */
  userAvatar(wsId: string, userId: string | null | undefined, real: string | null | undefined): string | null {
    const a = userId ? this.a.users.get(k(wsId, userId)) : undefined;
    if (a?.avatarHidden) return null;
    return this.avatarUrl(a) ?? (a?.name ? null : (real ?? null));
  }

  /**
   * Search helpers: aliases whose name matches `pattern` (a case-insensitive regex source) as Mongo clauses on
   * message fields, so searching for a custom name finds the same messages as searching for the real one.
   */
  matchClauses(pattern: string): Document[] {
    let re: RegExp;
    try {
      re = new RegExp(pattern, 'i');
    } catch {
      return [];
    }
    const out: Document[] = [];
    for (const n of this.a.named) {
      if (!re.test(n.name)) continue;
      // Workspace names are not searched (real ones aren't either): it would match every message of the workspace.
      if (n.kind === 'user') out.push({ workspace_id: n.workspaceId, user_id: n.id });
      else if (n.kind === 'channel') out.push({ workspace_id: n.workspaceId, channel_id: n.id });
    }
    return out;
  }

  /** (workspace, id) of aliases of one kind whose name contains `needle` (lower-cased). */
  idsMatching(kind: AliasKind, needle: string, wsId?: string): { workspaceId: string; id: string }[] {
    return this.a.named
      .filter((n) => n.kind === kind && (!wsId || n.workspaceId === wsId) && n.name.toLowerCase().includes(needle))
      .map((n) => ({ workspaceId: n.workspaceId, id: n.id }));
  }
}

/** The Namer for this request: real names as tooltips only for super admins. */
export async function namerFor(req: FastifyRequest): Promise<Namer> {
  return new Namer(await loadAliases(), apiBase(req), isSuperAdmin(req));
}

/** A Namer without real names (e.g. for events sent to many users), built once and shared. */
export async function namerWith(base: string, withOriginal: boolean): Promise<Namer> {
  return new Namer(await loadAliases(), base, withOriginal);
}
