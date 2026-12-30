// ============================================================
// Worker CMS plugin — Eventbrite connector.
//
// Connects an Eventbrite account and mirrors its attendees INTO the events/RSVP
// plugin as guests, so the existing dashboard, QR/kiosk check-in and EDM tooling
// apply to them. Check-in flows one way: Eventbrite → us (webhook + poll). The
// Eventbrite API cannot accept a check-in write-back, so local-only check-ins
// are surfaced for reconciliation instead (see admin.ts divergence report).
// ============================================================

import {
  allTenants,
  handleTenantEnroll,
  handleTenantRevoke,
  requireTenant,
  serveViewAsset,
  soleTenant,
  tenantByRef,
  tenantClientEnv,
  type Tenant,
} from '@lionrockjs/worker-cms-plugin';
import { CmsClient, CmsNotConfiguredError } from './cms';
import { adminView } from './templates/views';
import { handleAdmin, type AdminEnv } from './admin';
import { cmsUserId, cmsUserProof } from './permissions';
import { EventbriteClient } from './eventbrite';
import {
  getConnection,
  getToken,
  listConnections,
  verifyWebhookPathToken,
} from './connection';
import { JobTokenError, jobToken } from './job-token';
import { processWebhook, type WebhookPayload } from './webhook';
import { syncAllConnections } from './sync';
import MANIFEST from './manifest.json';

interface PluginEnv extends AdminEnv {
  PLUGIN_SECRET?: string;
  CMS_URL?: string;
  /** Multi-tenant registry: `tenant:<cms origin>` → TenantConfig JSON. When
   *  unbound, CMS_URL + PLUGIN_SECRET form the single legacy tenant. */
  TENANTS?: KVNamespace;
  VIEWS: Fetcher;
  EB_TOKENS?: KVNamespace;
  PUBLIC_BASE_URL?: string;
  /** Service token of the sync job (cron and webhook). For a CMS in TENANTS it goes in that record's `vars`. */
  SERVICE_TOKEN_SYNC?: string;
}

/** The sync runs for no user, so it proves itself with its service token. */
async function syncClient(baseEnv: PluginEnv, tenant: Tenant): Promise<CmsClient> {
  const cms = new CmsClient(tenantClientEnv(baseEnv, tenant));
  return cms.asJob(await jobToken(MANIFEST, baseEnv, tenant, 'SERVICE_TOKEN_SYNC', cms));
}

export default {
  async fetch(request: Request, baseEnv: PluginEnv, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/__plugin/tenants/enroll') {
      return handleTenantEnroll(request, baseEnv, { pluginId: MANIFEST.id });
    }
    if (path === '/__plugin/tenants/revoke') {
      return handleTenantRevoke(request, baseEnv);
    }

    // Secret-authenticated host calls resolve their tenant; handlers then run
    // against a tenant-scoped env, binding every CmsClient (and every KV token
    // key) to the calling CMS only.
    let env = baseEnv;
    const secretRequired = path.startsWith('/__plugin/hooks/')
      || path.startsWith('/__plugin/admin')
      || path === '/__plugin/edit';
    if (secretRequired) {
      const tenant = await requireTenant(request, baseEnv);
      if (tenant instanceof Response) return tenant;
      env = tenantClientEnv(baseEnv, tenant);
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
        const { token, canRevealPii } = cmsUserProof(request);
        cms = new CmsClient(env).actAs(cmsUserId(request), token, canRevealPii);
      } catch (error) {
        if (error instanceof CmsNotConfiguredError) {
          return adminView(env.VIEWS, 'Error', 'error', { heading: 'Eventbrite', message: error.message });
        }
        throw error;
      }
      return handleAdmin(request, env, cms, url, segments, ctx);
    }

    // ── Public: Eventbrite webhook callback ────────────────────────────────────
    // /webhook/:connectionId/:token — token is HMAC(connectionId, tenant signKey).
    // `?t=<ref>` picks the tenant whose key verifies the token (and whose CMS
    // receives the sync); URLs minted before the multi-tenant upgrade have no
    // ref and resolve while exactly one tenant is configured.
    const webhookMatch = path.match(/^\/webhook\/(\d+)\/([0-9a-f]+)$/);
    if (webhookMatch) {
      const ref = url.searchParams.get('t') ?? '';
      const tenant = ref ? await tenantByRef(baseEnv, ref) : await soleTenant(baseEnv);
      if (!tenant) return new Response('bad token', { status: 403 });
      return handleWebhook(request, baseEnv, tenant, ctx, Number(webhookMatch[1]), webhookMatch[2]);
    }

    return new Response('not found', { status: 404 });
  },

  async scheduled(_controller: ScheduledController, env: PluginEnv, ctx: ExecutionContext): Promise<void> {
    if (!env.EB_TOKENS) return;
    ctx.waitUntil((async () => {
      for (const tenant of await allTenants(env)) {
        if (!tenant.cmsUrl) continue;
        const tenantEnv = tenantClientEnv(env, tenant);
        try {
          // One tenant's failure must not starve the others' 15-min sync.
          const cms = await syncClient(env, tenant);
          const connections = await listConnections(cms);
          await syncAllConnections(
            cms,
            (token) => new EventbriteClient(token),
            (connectionId) => getToken(tenantEnv, connectionId),
            connections,
          );
        } catch (error) {
          console.error(`[eventbrite] scheduled sync failed for tenant ${tenant.id}`, error);
        }
      }
    })());
  },
};

async function handleWebhook(
  request: Request,
  baseEnv: PluginEnv,
  tenant: Tenant,
  ctx: ExecutionContext | undefined,
  connectionId: number,
  token: string,
): Promise<Response> {
  if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
  const env = tenantClientEnv(baseEnv, tenant);
  const signKey = env.SIGN_KEY || env.PLUGIN_SECRET;
  if (!signKey) return new Response('server misconfigured', { status: 500 });
  if (!(await verifyWebhookPathToken(signKey, connectionId, token))) {
    return new Response('bad token', { status: 403 });
  }

  const payload = (await request.json().catch(() => null)) as WebhookPayload | null;
  if (!payload) return new Response('ok'); // Eventbrite test pings have no body.

  let cms: CmsClient;
  try {
    cms = await syncClient(baseEnv, tenant);
  } catch (error) {
    if (error instanceof JobTokenError) console.error(`[eventbrite] ${error.message}`);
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



export { CmsReplay } from '@lionrockjs/worker-cms-plugin';
