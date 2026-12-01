import { isAdmin, isSuperAdmin, requireUser, visibleWorkspaceIds } from '../auth.js';
import type { FastifyInstance } from 'fastify';
import { bus, type AppPingEvent, type MessagesIngestedEvent, type NotificationEvent, type SyncRunEvent } from '../events.js';
import { apiBase, type Namer, namerWith } from '../services/aliases.js';

/** The notification as this viewer sees it: custom names / photos, real names only for super admins. */
function renameNotification(e: NotificationEvent, namer: Namer) {
  const { channelHidden: _hidden, ...data } = e;
  const ws = e.workspaceId;
  return {
    ...data,
    workspaceName: namer.workspaceName(ws, e.workspaceName),
    workspaceOriginalName: namer.workspaceOriginal(ws, e.workspaceName),
    workspaceIconUrl: namer.workspaceIcon(ws, e.workspaceIconUrl),
    channelName: namer.channelName(ws, e.channelId, e.channelType, e.channelName),
    channelOriginalName: namer.channelOriginal(ws, e.channelId, e.channelType, e.channelName),
    messages: e.messages.map((m) => ({
      ...m,
      userName: namer.userName(ws, m.userId, m.userName),
      userOriginalName: namer.userOriginal(ws, m.userId, m.userName),
      avatarUrl: namer.userAvatar(ws, m.userId, m.avatarUrl),
    })),
  };
}

/** Server-Sent Events: pushes ingest activity to open frontend tabs so views refresh live. */
export async function streamRoutes(app: FastifyInstance) {
  app.addHook('onRequest', requireUser);

  app.get('/stream', async (req, reply) => {
    // Viewers limited to some communities only get events for those; re-read periodically so access changes apply.
    let allowed = await visibleWorkspaceIds(req);
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'Access-Control-Allow-Origin': req.headers.origin ?? '*',
      'Access-Control-Allow-Credentials': 'true',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 3000\n\n');

    const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const onMessages = (e: MessagesIngestedEvent) => {
      if (allowed && !allowed.has(e.workspaceId)) return;
      queue = queue
        .then(() => namerWith(base, superAdmin))
        .then((namer) => {
          const { channelType: _type, ...data } = e;
          send('messages', { ...data, channelName: namer.channelName(e.workspaceId, e.channelId, e.channelType, e.channelName) });
        })
        .catch(() => {});
    };
    const onRun = (e: SyncRunEvent) => send('sync_run', e);
    // Same rules as reading the conversation: community access, and admin-hidden conversations for admins only.
    const admin = isAdmin(req);
    const superAdmin = isSuperAdmin(req);
    const base = apiBase(req);
    // Names go through the custom names (real ones as tooltips for super admins). Chained to keep the order.
    let queue: Promise<unknown> = Promise.resolve();
    const onNotification = (e: NotificationEvent) => {
      if (allowed && !allowed.has(e.workspaceId)) return;
      if (e.channelHidden && !admin) return;
      queue = queue
        .then(() => namerWith(base, superAdmin))
        .then((namer) => send('notification', renameNotification(e, namer)))
        .catch(() => {});
    };
    const userId = req.user!.id;
    const onAppPing = (e: AppPingEvent) => (!e.userIds || e.userIds.includes(userId)) && send('app_ping', {});
    const heartbeat = setInterval(() => {
      res.write(': ping\n\n');
      visibleWorkspaceIds(req).then((ids) => (allowed = ids), () => {});
    }, 25_000);

    bus.on('messages', onMessages);
    bus.on('sync_run', onRun);
    bus.on('notification', onNotification);
    bus.on('app_ping', onAppPing);
    req.raw.on('close', () => {
      clearInterval(heartbeat);
      bus.off('messages', onMessages);
      bus.off('sync_run', onRun);
      bus.off('notification', onNotification);
      bus.off('app_ping', onAppPing);
    });
  });
}
