// ============================================================
// Worker CMS plugin — Eventbrite connector.
//
// Connects an Eventbrite account and mirrors its attendees INTO the events/RSVP
// plugin as guests, so the existing dashboard, QR/kiosk check-in and EDM tooling
// apply to them. Check-in flows one way: Eventbrite → us (webhook + poll). The
// Eventbrite API cannot accept a check-in write-back, so local-only check-ins
// are surfaced for reconciliation instead (see admin.ts divergence report).
// ============================================================

import { redirect, requirePluginSecret, serveViewAsset } from '@lionrockjs/worker-cms-plugin';
import { CmsClient, CmsNotConfiguredError } from './cms';
import { adminView } from './templates/views';
import { ADMIN_BASE, handleAdmin, type AdminEnv } from './admin';
import { cmsUserId } from './permissions';
import { EventbriteClient } from './eventbrite';
import {
  getConnection,
  getToken,
  listConnections,
  verifyWebhookPathToken,
} from './connection';
import { processWebhook, type WebhookPayload } from './webhook';
import { syncAllConnections } from './sync';
import MANIFEST from './manifest.json';

interface PluginEnv extends AdminEnv {
  PLUGIN_SECRET?: string;
  CMS_URL?: string;
  VIEWS: Fetcher;
  EB_TOKENS?: KVNamespace;
  PUBLIC_BASE_URL?: string;
}

export default {
  async fetch(request: Request, env: PluginEnv, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    const secretRequired = path.startsWith('/__plugin/hooks/')
      || path.startsWith('/__plugin/admin')
      || path === '/__plugin/edit';
    if (secretRequired) {
      const forbidden = requirePluginSecret(request, env.PLUGIN_SECRET);
      if (forbidden) return forbidden;
    }

    if (path === '/__plugin/manifest') return Response.json(MANIFEST);

    if (path.startsWith('/__plugin/views/')) {
      return serveViewAsset(env.VIEWS, path.slice('/__plugin/views'.length) || '/');
    }
    if (path.startsWith('/assets/')) return serveViewAsset(env.VIEWS, path);

    if (path.startsWith('/__plugin/hooks/')) {
      // No CMS hooks are needed; acknowledge so the host does not retry.
      return new Response('ok');
    }

    if (path.startsWith('/__plugin/admin')) {
      const rest = path.replace(/^\/__plugin\/admin\/?/, '');
      const segments = rest.split('/').filter(Boolean);
      let cms: CmsClient;
      try {
        cms = new CmsClient(env).actAs(cmsUserId(request));
      } catch (error) {
        if (error instanceof CmsNotConfiguredError) {
          return adminView(env.VIEWS, 'Error', 'error', { heading: 'Eventbrite', message: error.message });
        }
        throw error;
      }
      return handleAdmin(request, env, cms, url, segments, ctx);
    }

    // ── Public: Eventbrite webhook callback ────────────────────────────────────
    // /webhook/:connectionId/:token — token is HMAC(connectionId, PLUGIN_SECRET).
    const webhookMatch = path.match(/^\/webhook\/(\d+)\/([0-9a-f]+)$/);
    if (webhookMatch) return handleWebhook(request, env, ctx, Number(webhookMatch[1]), webhookMatch[2]);

    return new Response('not found', { status: 404 });
  },

  async scheduled(_controller: ScheduledController, env: PluginEnv, ctx: ExecutionContext): Promise<void> {
    if (!env.CMS_URL || !env.PLUGIN_SECRET || !env.EB_TOKENS) return;
    const cms = new CmsClient(env);
    ctx.waitUntil(
      (async () => {
        const connections = await listConnections(cms);
        await syncAllConnections(
          cms,
          (token) => new EventbriteClient(token),
          (connectionId) => getToken(env, connectionId),
          connections,
        );
      })().catch((error) => console.error('[eventbrite] scheduled sync failed', error)),
    );
  },
};

async function handleWebhook(
  request: Request,
  env: PluginEnv,
  ctx: ExecutionContext | undefined,
  connectionId: number,
  token: string,
): Promise<Response> {
  if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
  if (!env.PLUGIN_SECRET) return new Response('server misconfigured', { status: 500 });
  if (!(await verifyWebhookPathToken(env.PLUGIN_SECRET, connectionId, token))) {
    return new Response('bad token', { status: 403 });
  }

  const payload = (await request.json().catch(() => null)) as WebhookPayload | null;
  if (!payload) return new Response('ok'); // Eventbrite test pings have no body.

  let cms: CmsClient;
  try {
    cms = new CmsClient(env);
  } catch {
    return new Response('server misconfigured', { status: 500 });
  }

  const process = async () => {
    const connection = await getConnection(cms, connectionId);
    if (!connection) return;
    const ebToken = await getToken(env, connectionId);
    if (!ebToken) return;
    await processWebhook(cms, new EventbriteClient(ebToken), connection, payload);
  };

  // Ack fast; do the fetch + upsert after responding so Eventbrite does not retry.
  if (ctx) ctx.waitUntil(process().catch((error) => console.error('[eventbrite] webhook processing failed', error)));
  else await process();

  return new Response('ok');
}

export { ADMIN_BASE };
