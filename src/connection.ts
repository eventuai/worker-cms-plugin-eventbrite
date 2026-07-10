// ============================================================
// Eventbrite connection state.
//
// A connection is a CMS `eb_connection` page (this plugin's OWN blueprint) that
// holds non-secret metadata: which org, the registered webhook id, last sync
// time. The Eventbrite private token is a secret, so it lives in KV keyed by the
// connection page id — never in the page lect.
// ============================================================

import { attr, type CmsClient, type CmsPage } from './cms';
import { signPayload, verifyPayload } from './crypto';

export interface ConnectionEnv {
  EB_TOKENS?: KVNamespace;
  PLUGIN_SECRET?: string;
  /** Tenant public-token signing key (tenantClientEnv overlay); falls back to PLUGIN_SECRET. */
  SIGN_KEY?: string;
  /** Set by tenantClientEnv() — scopes KV token keys and webhook URLs per tenant. */
  CMS_TENANT_REF?: string;
  /** '1' only for the env-fallback (pre-multi-tenant) tenant. */
  CMS_TENANT_LEGACY?: string;
}

const TOKEN_PREFIX = 'token:';

/**
 * KV key for a connection's Eventbrite token. Connection ids are CMS page ids,
 * which collide across tenants — so KV-defined tenants' keys carry the tenant
 * ref. The env-fallback (pre-multi-tenant) tenant keeps the unscoped keys it
 * has always used, so existing tokens survive the upgrade; moving that tenant
 * into the TENANTS KV registry later requires reconnecting (or renaming its
 * `token:<id>` keys to `token:<ref>:<id>`).
 */
function tokenKey(env: ConnectionEnv, connectionId: number): string {
  return env.CMS_TENANT_REF && env.CMS_TENANT_LEGACY !== '1'
    ? `${TOKEN_PREFIX}${env.CMS_TENANT_REF}:${connectionId}`
    : `${TOKEN_PREFIX}${connectionId}`;
}

export interface Connection {
  id: number;
  name: string;
  orgId: string;
  orgName: string;
  webhookId: string;
  syncedAt: string;
}

export function toConnection(page: CmsPage): Connection {
  return {
    id: page.id,
    name: page.name,
    orgId: attr(page.lect, 'org_id'),
    orgName: attr(page.lect, 'org_name') || page.name,
    webhookId: attr(page.lect, 'webhook_id'),
    syncedAt: attr(page.lect, 'synced_at'),
  };
}

export async function listConnections(cms: CmsClient): Promise<Connection[]> {
  const { pages } = await cms.list('eb_connection', { limit: 200 });
  return pages.map(toConnection);
}

export async function getConnection(cms: CmsClient, id: number): Promise<Connection | null> {
  const page = await cms.get(id).catch(() => null);
  if (!page || page.page_type !== 'eb_connection') return null;
  return toConnection(page);
}

export async function createConnection(
  cms: CmsClient,
  input: { orgId: string; orgName: string; webhookId?: string },
): Promise<Connection> {
  const page = await cms.create({
    page_type: 'eb_connection',
    name: input.orgName || `Eventbrite ${input.orgId}`,
    lect: {
      _type: 'eb_connection',
      org_id: input.orgId,
      org_name: input.orgName,
      webhook_id: input.webhookId ?? '',
      synced_at: '',
    },
  });
  return toConnection(page);
}

export async function updateConnection(cms: CmsClient, id: number, lect: Record<string, unknown>): Promise<void> {
  await cms.update(id, { lect });
}

export async function deleteConnection(cms: CmsClient, id: number): Promise<void> {
  await cms.remove(id);
}

// ── Token storage (KV) ────────────────────────────────────────────────────────

export async function putToken(env: ConnectionEnv, connectionId: number, token: string): Promise<void> {
  if (!env.EB_TOKENS) throw new Error('EB_TOKENS KV binding is not configured');
  await env.EB_TOKENS.put(tokenKey(env, connectionId), token);
}

export async function getToken(env: ConnectionEnv, connectionId: number): Promise<string | null> {
  if (!env.EB_TOKENS) return null;
  return env.EB_TOKENS.get(tokenKey(env, connectionId));
}

export async function deleteToken(env: ConnectionEnv, connectionId: number): Promise<void> {
  if (!env.EB_TOKENS) return;
  await env.EB_TOKENS.delete(tokenKey(env, connectionId));
}

// ── Webhook path token ─────────────────────────────────────────────────────────
// Eventbrite does not sign webhook payloads, so the endpoint URL carries an
// HMAC-of-the-connection-id token that only we can mint/verify. An attacker who
// guesses the connection id still cannot forge the token without PLUGIN_SECRET.

export function webhookPathToken(secret: string, connectionId: number): Promise<string> {
  return signPayload(secret, `eb-webhook:${connectionId}`);
}

export function verifyWebhookPathToken(secret: string, connectionId: number, token: string): Promise<boolean> {
  return verifyPayload(secret, `eb-webhook:${connectionId}`, token);
}

export async function webhookEndpointUrl(secret: string, publicBase: string, connectionId: number, tenantRef = ''): Promise<string> {
  const token = await webhookPathToken(secret, connectionId);
  // `?t=<ref>` routes the shared webhook endpoint to the minting tenant; a
  // swapped ref just fails token verification under the other tenant's key.
  return `${publicBase.replace(/\/+$/, '')}/webhook/${connectionId}/${token}${tenantRef ? `?t=${tenantRef}` : ''}`;
}
