// ============================================================
// Eventbrite plugin admin UI.
//
// Reached via the host proxy: /admin/plugins/eventbrite/<rest> →
// /__plugin/admin/<rest>. Renders HTML fragments the host wraps in its admin
// chrome (x-cms-chrome). Manage actions require the `eventbrite:manage`
// permission; view actions require `eventbrite:view` (see permissions.ts).
// ============================================================

import { adminView } from './templates/views';
import { redirect } from '@lionrockjs/worker-cms-plugin';
import { CmsApiError, type CmsClient } from './cms';
import { EventbriteApiError, EventbriteClient } from './eventbrite';
import {
  createConnection,
  deleteConnection,
  deleteToken,
  getConnection,
  getToken,
  listConnections,
  putToken,
  toConnection,
  updateConnection,
  webhookEndpointUrl,
  type ConnectionEnv,
} from './connection';
import { syncEvent } from './sync';
import { listGuestsOfList } from './cms';
import { WEBHOOK_ACTIONS } from './webhook';
import { eventbriteAccessForRequest, forbidden, type EventbriteAccess } from './permissions';

export const ADMIN_BASE = '/admin/plugins/eventbrite';
const EVENTS_ADMIN_BASE = '/admin/plugins/events';

export interface AdminEnv extends ConnectionEnv {
  CMS_URL?: string;
  PLUGIN_SECRET?: string;
  PUBLIC_BASE_URL?: string;
  VIEWS: Fetcher;
}

function wantsJson(url: URL): boolean {
  const format = url.searchParams.get('format')?.trim().toLowerCase();
  const json = url.searchParams.get('json')?.trim().toLowerCase();
  return format === 'json' || (url.searchParams.has('json') && json !== '0' && json !== 'false');
}

function withFlash(path: string, message: string): string {
  const separator = path.includes('?') ? '&' : '?';
  return `${path}${separator}flash=${encodeURIComponent(message)}`;
}

function errorPanel(env: AdminEnv, message: string, jsonOnly = false): Promise<Response> {
  return adminView(env.VIEWS, 'Error', 'error', { heading: 'Eventbrite', message }, jsonOnly);
}

function runBackground(ctx: ExecutionContext | undefined, label: string, task: () => Promise<unknown>): Promise<void> | void {
  const promise = Promise.resolve().then(task);
  if (ctx) {
    ctx.waitUntil(promise.catch((error) => console.error(`[eventbrite] ${label} failed`, error)));
    return;
  }
  return promise.then(() => undefined);
}

export async function handleAdmin(
  request: Request,
  env: AdminEnv,
  cms: CmsClient,
  url: URL,
  segments: string[],
  ctx: ExecutionContext | undefined,
): Promise<Response> {
  const access = eventbriteAccessForRequest(request);
  if (!access.canView) return forbidden();
  const jsonOnly = wantsJson(url);

  try {
    const first = segments[0] ?? '';

    if (first === '' ) return await connectionsList(env, cms, url, jsonOnly, access);
    if (first === 'connect') {
      if (!access.canManage) return forbidden();
      if (request.method !== 'POST') return redirect(ADMIN_BASE);
      return await connect(request, env, cms, ctx);
    }

    const connId = Number(first);
    if (!Number.isFinite(connId) || connId <= 0) return await errorPanel(env, 'Unknown connection.', jsonOnly);
    const connection = await getConnection(cms, connId);
    if (!connection) return await errorPanel(env, 'Connection not found.', jsonOnly);

    const sub = segments[1] ?? '';
    if (sub === '') return await connectionDashboard(env, cms, connection.id, url, jsonOnly, access);

    if (sub === 'divergence') return await divergenceReport(env, cms, connection.id, url, jsonOnly);

    if (!access.canManage) return forbidden();

    if (sub === 'sync-all' && request.method === 'POST') return await syncAll(env, cms, connection.id, ctx);
    if (sub === 'events' && segments[2] && segments[3] === 'sync' && request.method === 'POST') {
      return await syncOne(env, cms, connection.id, segments[2], ctx);
    }
    if (sub === 'disconnect' && request.method === 'POST') return await disconnect(env, cms, connection.id);
    if (sub === 'settings') {
      if (request.method === 'POST') return await saveSettings(request, env, cms, connection.id);
      return await settingsView(env, cms, connection.id, url, jsonOnly);
    }

    return await errorPanel(env, 'Not found.', jsonOnly);
  } catch (error) {
    if (error instanceof CmsApiError) {
      return await errorPanel(env, `CMS responded ${error.status} (${error.code}). Check that this plugin is approved to read and write event, mail_list and guest pages.`, jsonOnly);
    }
    if (error instanceof EventbriteApiError) {
      return await errorPanel(env, `Eventbrite responded ${error.status}: ${error.detail}`, jsonOnly);
    }
    throw error;
  }
}

// ── Views ────────────────────────────────────────────────────────────────────

async function connectionsList(env: AdminEnv, cms: CmsClient, url: URL, jsonOnly: boolean, access: EventbriteAccess): Promise<Response> {
  const connections = await listConnections(cms);
  return adminView(env.VIEWS, 'Eventbrite', 'connections', {
    flash: url.searchParams.get('flash') ?? '',
    canManage: access.canManage,
    hasPublicBase: Boolean(env.PUBLIC_BASE_URL),
    connectAction: `${ADMIN_BASE}/connect`,
    connections: connections.map((connection) => ({
      name: connection.orgName,
      href: `${ADMIN_BASE}/${connection.id}`,
      syncedAt: connection.syncedAt ? connection.syncedAt.replace('T', ' ').slice(0, 16) : 'never',
      hasWebhook: Boolean(connection.webhookId),
    })),
  }, jsonOnly);
}

async function connectionDashboard(env: AdminEnv, cms: CmsClient, connId: number, url: URL, jsonOnly: boolean, access: EventbriteAccess): Promise<Response> {
  const connection = (await getConnection(cms, connId))!;
  const token = await getToken(env, connId);

  let events: Array<{ id: string; name: string; start: string; status: string }> = [];
  let apiError = '';
  if (token && connection.orgId) {
    try {
      const eb = new EventbriteClient(token);
      events = (await eb.listEvents(connection.orgId)).map((event) => ({
        id: event.id,
        name: event.name?.text?.trim() || `Event ${event.id}`,
        start: (event.start?.local ?? '').replace('T', ' ').slice(0, 16),
        status: event.status ?? '',
      }));
    } catch (error) {
      apiError = error instanceof EventbriteApiError ? `${error.status}: ${error.detail}` : String(error);
    }
  } else {
    apiError = 'No Eventbrite token stored for this connection. Re-enter it under Settings.';
  }

  // Which Eventbrite events are already mapped to a CMS event.
  const { pages: cmsEvents } = await cms.list('event', { limit: 500 });
  const mapped = new Map<string, number>();
  for (const page of cmsEvents) {
    const ebId = String(page.lect.eventbrite_event_id ?? '');
    if (ebId) mapped.set(ebId, page.id);
  }

  return adminView(env.VIEWS, connection.orgName, 'connection-dashboard', {
    flash: url.searchParams.get('flash') ?? '',
    canManage: access.canManage,
    orgName: connection.orgName,
    backHref: ADMIN_BASE,
    syncedAt: connection.syncedAt ? connection.syncedAt.replace('T', ' ').slice(0, 16) : 'never',
    hasWebhook: Boolean(connection.webhookId),
    hasPublicBase: Boolean(env.PUBLIC_BASE_URL),
    apiError,
    syncAllAction: `${ADMIN_BASE}/${connId}/sync-all`,
    settingsHref: `${ADMIN_BASE}/${connId}/settings`,
    divergenceHref: `${ADMIN_BASE}/${connId}/divergence`,
    disconnectAction: `${ADMIN_BASE}/${connId}/disconnect`,
    events: events.map((event) => {
      const cmsId = mapped.get(event.id);
      return {
        name: event.name,
        start: event.start,
        status: event.status,
        mapped: cmsId != null,
        cmsEventHref: cmsId != null ? `${EVENTS_ADMIN_BASE}/events/${cmsId}` : '',
        syncAction: `${ADMIN_BASE}/${connId}/events/${event.id}/sync`,
      };
    }),
  }, jsonOnly);
}

async function divergenceReport(env: AdminEnv, cms: CmsClient, connId: number, url: URL, jsonOnly: boolean): Promise<Response> {
  const connection = (await getConnection(cms, connId))!;
  // Mapped events for this connection's org → their attendee lists → local-only guests.
  const { pages: cmsEvents } = await cms.list('event', { limit: 500 });
  const orgEvents = cmsEvents.filter((page) => String(page.lect.eventbrite_org_id ?? '') === connection.orgId);
  const { pages: lists } = await cms.list('mail_list', { limit: 500 });

  const rows: Array<{ event: string; name: string; email: string; href: string }> = [];
  for (const event of orgEvents) {
    const eventLists = lists.filter((list) => String((list.lect._pointers as Record<string, unknown> | undefined)?.event ?? '') === String(event.id));
    for (const list of eventLists) {
      const guests = await listGuestsOfList(cms, list.id);
      for (const guest of guests) {
        if (String(guest.lect.checkin_divergent ?? '') !== 'local_only') continue;
        rows.push({
          event: event.name,
          name: guest.name,
          email: String(guest.lect.email ?? ''),
          href: `/admin/pages/${guest.id}/edit?return_to=${encodeURIComponent(`${ADMIN_BASE}/${connId}`)}`,
        });
      }
    }
  }

  return adminView(env.VIEWS, `Local-only check-ins — ${connection.orgName}`, 'divergence', {
    flash: url.searchParams.get('flash') ?? '',
    orgName: connection.orgName,
    backHref: `${ADMIN_BASE}/${connId}`,
    // Hidden in full, although this user may see personal data: the plugin still needs its approval.
    needsRevealApproval: rows.some((row) => row.name === '***'),
    rows,
    total: rows.length,
  }, jsonOnly);
}

async function settingsView(env: AdminEnv, cms: CmsClient, connId: number, url: URL, jsonOnly: boolean): Promise<Response> {
  const connection = (await getConnection(cms, connId))!;
  const hasToken = Boolean(await getToken(env, connId));
  return adminView(env.VIEWS, `Settings — ${connection.orgName}`, 'settings', {
    flash: url.searchParams.get('flash') ?? '',
    orgName: connection.orgName,
    orgId: connection.orgId,
    backHref: `${ADMIN_BASE}/${connId}`,
    action: `${ADMIN_BASE}/${connId}/settings`,
    hasToken,
    hasWebhook: Boolean(connection.webhookId),
    hasPublicBase: Boolean(env.PUBLIC_BASE_URL),
  }, jsonOnly);
}

// ── Actions ──────────────────────────────────────────────────────────────────

async function connect(request: Request, env: AdminEnv, cms: CmsClient, ctx: ExecutionContext | undefined): Promise<Response> {
  const form = await request.formData();
  const token = String(form.get('token') ?? '').trim();
  if (!token) return redirect(withFlash(ADMIN_BASE, 'Paste an Eventbrite private token.'));

  const eb = new EventbriteClient(token);
  await eb.getMe(); // validates the token (throws EventbriteApiError on 401)
  const orgs = await eb.listOrganizations();
  const org = orgs[0];
  if (!org) return errorPanel(env, 'This token has no Eventbrite organization. Use a token from an account that owns events.');

  const connection = await createConnection(cms, { orgId: org.id, orgName: org.name });
  await putToken(env, connection.id, token);

  let flash = `Connected ${org.name}.`;
  if (orgs.length > 1) flash += ` (Using the first of ${orgs.length} organizations.)`;
  await registerWebhook(env, cms, eb, connection.id, org.id).then((message) => { flash += message; });

  return redirect(withFlash(`${ADMIN_BASE}/${connection.id}`, flash));
}

/** Registers (or notes the absence of) the Eventbrite webhook. Returns a flash suffix. */
async function registerWebhook(env: AdminEnv, cms: CmsClient, eb: EventbriteClient, connId: number, orgId: string): Promise<string> {
  const signKey = env.SIGN_KEY || env.PLUGIN_SECRET;
  if (!env.PUBLIC_BASE_URL || !signKey) {
    return ' Set PUBLIC_BASE_URL to enable real-time webhooks (polling still syncs every 15 min).';
  }
  try {
    const endpoint = await webhookEndpointUrl(signKey, env.PUBLIC_BASE_URL, connId, env.CMS_TENANT_REF ?? '');
    const webhook = await eb.createWebhook(endpoint, WEBHOOK_ACTIONS, orgId);
    await updateConnection(cms, connId, { webhook_id: webhook.id });
    return ' Real-time webhook registered.';
  } catch (error) {
    console.error('[eventbrite] webhook registration failed', error);
    return ' (Webhook registration failed; polling will still sync.)';
  }
}

async function syncOne(env: AdminEnv, cms: CmsClient, connId: number, ebEventId: string, ctx: ExecutionContext | undefined): Promise<Response> {
  const connection = (await getConnection(cms, connId))!;
  const token = await getToken(env, connId);
  if (!token) return redirect(withFlash(`${ADMIN_BASE}/${connId}`, 'No token stored — re-enter it under Settings.'));
  const eb = new EventbriteClient(token);

  const pending = runBackground(ctx, `sync event ${ebEventId}`, () => syncEvent(cms, eb, connection, ebEventId));
  if (pending) await pending;
  const message = ctx ? 'Import started — attendees are syncing in the background.' : 'Attendees synced.';
  return redirect(withFlash(`${ADMIN_BASE}/${connId}`, message));
}

async function syncAll(env: AdminEnv, cms: CmsClient, connId: number, ctx: ExecutionContext | undefined): Promise<Response> {
  const connection = (await getConnection(cms, connId))!;
  const token = await getToken(env, connId);
  if (!token) return redirect(withFlash(`${ADMIN_BASE}/${connId}`, 'No token stored — re-enter it under Settings.'));
  const eb = new EventbriteClient(token);

  const task = async () => {
    const events = await eb.listEvents(connection.orgId);
    for (const event of events) await syncEvent(cms, eb, connection, event.id).catch((error) => console.error('[eventbrite] sync-all event failed', error));
  };
  const pending = runBackground(ctx, `sync-all ${connId}`, task);
  if (pending) await pending;
  return redirect(withFlash(`${ADMIN_BASE}/${connId}`, ctx ? 'Syncing all events in the background.' : 'All events synced.'));
}

async function disconnect(env: AdminEnv, cms: CmsClient, connId: number): Promise<Response> {
  const page = await cms.get(connId).catch(() => null);
  const connection = page && page.page_type === 'eb_connection' ? toConnection(page) : null;
  const token = await getToken(env, connId);
  if (connection?.webhookId && token) {
    await new EventbriteClient(token).deleteWebhook(connection.webhookId).catch((error) => console.error('[eventbrite] webhook delete failed', error));
  }
  await deleteToken(env, connId);
  await deleteConnection(cms, connId);
  return redirect(withFlash(ADMIN_BASE, 'Disconnected. Imported events and guests were kept.'));
}

async function saveSettings(request: Request, env: AdminEnv, cms: CmsClient, connId: number): Promise<Response> {
  const connection = (await getConnection(cms, connId))!;
  const form = await request.formData();
  const token = String(form.get('token') ?? '').trim();
  const action = String(form.get('action') ?? '').trim();

  if (token) {
    const eb = new EventbriteClient(token);
    await eb.getMe(); // validate before storing
    await putToken(env, connId, token);
  }

  let flash = token ? 'Token updated.' : 'No changes.';
  if (action === 'register_webhook') {
    const storedToken = token || (await getToken(env, connId));
    if (storedToken) flash += await registerWebhook(env, cms, new EventbriteClient(storedToken), connId, connection.orgId);
    else flash = 'Enter a token first.';
  }
  return redirect(withFlash(`${ADMIN_BASE}/${connId}/settings`, flash));
}
