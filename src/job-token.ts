// ============================================================
// Proof for work that no signed-in user started.
//
// A cron run, webhook or signed link proves itself with a service token. An
// administrator issues one for each job and CMS, with the pages it may touch
// (cms/docs/plugin-service-grants.md). The CMS takes a token only from a plugin
// whose manifest requires `scoped-service-identity`, and then refuses every
// write that has neither a token nor a proven user. So a job without its token
// stops here.
//
// The Enterprise Form, event-action, Eventbrite, Google Sheet, Media Watch and
// procurement plugins each keep a copy of this file.
// ============================================================

import type { CmsProtocol, Tenant } from '@lionrockjs/worker-cms-plugin';

const CONTROL = 'scoped-service-identity';

export class JobTokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JobTokenError';
  }
}

/**
 * The token of one job on one CMS, or undefined while the manifest does not
 * require service identity. Throws when the job cannot prove itself.
 */
export async function jobToken(
  manifest: object,
  env: object,
  tenant: Tenant,
  name: string,
  cms: { getProtocol(): Promise<CmsProtocol> },
): Promise<string | undefined> {
  if (!(manifest as { requiresSecurity?: string[] }).requiresSecurity?.includes(CONTROL)) return undefined;
  // A Worker secret is for the CMS in the Worker's own settings. Never send it to another one.
  const token = tenant.vars[name] ?? (tenant.legacy ? (env as Record<string, unknown>)[name] : undefined);
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43,128}$/.test(token)) {
    throw new JobTokenError(`${name} is missing or malformed for ${tenant.id}, so this job did not run. Issue a service grant and store its token.`);
  }
  const offer = await cms.getProtocol().catch(() => undefined);
  const capabilities = offer?.security?.capabilities;
  if (!Number.isSafeInteger(offer?.version) || offer?.security?.version !== 1 || !Array.isArray(capabilities)
      || !capabilities.every(name => typeof name === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(name))
      || new Set(capabilities).size !== capabilities.length
      || !capabilities.includes(CONTROL)) {
    throw new JobTokenError(`${tenant.id} does not support service tokens, so this job did not run.`);
  }
  return token;
}

/**
 * Whether to send the token with a call. The CMS refuses it on calls that need
 * no proof. `reads` is for a job whose grant shows it real contact details.
 */
export function takesJobToken(method: string | undefined, url: string, reads: boolean): boolean {
  const path = new URL(url).pathname.replace(/^.*?\/__cms/, '');
  if (/^\/pages\/(?:list-batch|search)$/.test(path)) return reads;
  if (!method || method === 'GET') return reads && /^\/pages(?:\/[^/]+)?$/.test(path);
  return /^\/(?:files|holds|credits\/usage|pages(?:\/.+)?)$/.test(path) && path !== '/pages/lookup';
}
