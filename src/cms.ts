import { signedCmsFetch } from '@lionrockjs/worker-cms-plugin';
// ============================================================
// Eventbrite plugin — CMS bridge.
//
// Reuses the shared Plugin API client/types and neutral lect readers from
// @lionrockjs/worker-cms-plugin. This plugin writes `event`, `mail_list` and
// `guest` pages that are OWNED by the events plugin's blueprint — the host lets
// us because they are declared here as writeTypes/readTypes and admin-approved
// (see manifest.json + README). We never redeclare their blueprints, so the
// events plugin's page editor and dashboard keep owning them.
// ============================================================

import {
  attr,
  compareByWeightThenName,
  items,
  localized,
  pointer,
  type CmsClientEnv,
  type CmsPage,
  type CmsPageInput,
  CmsApiError,
  CmsNotConfiguredError,
} from '@lionrockjs/worker-cms-plugin';
import { takesJobToken } from './job-token';
import { PageRefClient } from './page-ref';

/** Manifest id — must equal MANIFEST.id and the CMS-registered plugin id. */
export const PLUGIN_ID = 'eventbrite';

export {
  CmsApiError,
  CmsNotConfiguredError,
  attr,
  compareByWeightThenName,
  items,
  localized,
  pointer,
  type CmsClientEnv,
  type CmsPage,
  type CmsPageInput,
};

/**
 * CmsClient that stamps x-acting-user-id (when set) onto every call, so the
 * host charges credit costs to the signed-in admin. Mirrors the wrapper in
 * cms-plugin-events/src/cms.ts.
 */
export class CmsClient extends PageRefClient {
  private actingUserId: string | null = null;
  private actingUserToken: string | null = null;
  /** Only the check-in report shows guests, and only to someone who may see them. */
  private canRevealPii = false;
  private jobProof?: string;

  constructor(env: CmsClientEnv) {
    super({
      cmsUrl: env.CMS_URL,
      pluginSecret: env.PLUGIN_SECRET,
      pluginId: PLUGIN_ID,
      // Every call carries the plugin secret, so a redirect is never followed.
      fetcher: (input, init) => signedCmsFetch(env.PLUGIN_SECRET, input, { ...this.actingRequestInit(String(input), init), redirect: 'manual' }),
    });
  }

  /** `token` is the host's proof of who the user is; `canRevealPii` whether they may see personal data. */
  actAs(userId: string | number | null | undefined, token: string | null = null, canRevealPii = false): this {
    this.actingUserId = userId === null || userId === undefined || userId === '' ? null : String(userId);
    this.actingUserToken = this.actingUserId === null ? null : token;
    this.canRevealPii = canRevealPii;
    return this;
  }

  /** Proves the writes of a job without a user (job-token.ts). */
  asJob(token: string | undefined): this {
    this.jobProof = token;
    return this;
  }

  get hasActingUser(): boolean {
    return this.actingUserId !== null;
  }

  private actingRequestInit(url: string, init?: RequestInit): RequestInit {
    const headers = new Headers(init?.headers);
    if (this.actingUserId) headers.set('x-acting-user-id', this.actingUserId);
    if (this.actingUserToken) headers.set('x-acting-user-token', this.actingUserToken);
    if (this.jobProof && takesJobToken(init?.method, url, false)) headers.set('x-cms-service-token', this.jobProof);
    // Syncing never reads a guest's name or address: those come from Eventbrite.
    if (!this.canRevealPii) headers.set('x-mask-style', 'partial');
    return { ...init, headers: Object.fromEntries(headers.entries()) };
  }
}

/**
 * Real check-in entries for a guest. The host seeds every blueprint block,
 * including `checkin`, with one empty row on create; a row counts only once it
 * carries an actual status or date. (Copied from cms-plugin-events so this
 * plugin agrees with the events dashboard on what "checked in" means.)
 */
export function checkins(lect: Record<string, unknown>): Array<Record<string, unknown>> {
  return items(lect, 'checkin').filter(
    (entry) => String(entry.status ?? '').trim() !== '' || String(entry.date ?? '').trim() !== '',
  );
}

/** All pages of a type carrying a given lect scalar value, paging past the host's per-request cap. */
export async function listAllByLect(
  cms: CmsClient,
  pageType: string,
  match: (lect: Record<string, unknown>) => boolean,
  { limit = 500, cap = 5000 }: { limit?: number; cap?: number } = {},
): Promise<CmsPage[]> {
  const out: CmsPage[] = [];
  for (let offset = 0; offset < cap; offset += limit) {
    const { pages, total } = await cms.list(pageType, { limit, offset });
    for (const page of pages) if (match(page.lect)) out.push(page);
    if (offset + pages.length >= total || pages.length === 0) break;
  }
  return out;
}

/** Guests of a list (by the canonical `mail_list` lect pointer), paging past the cap. */
export async function listGuestsOfList(
  cms: CmsClient,
  listId: number,
  { limit = 500, cap = 20000 }: { limit?: number; cap?: number } = {},
): Promise<CmsPage[]> {
  const out: CmsPage[] = [];
  for (let offset = 0; offset < cap; offset += limit) {
    const { pages, total } = await cms.list('guest', { pointer: { key: 'mail_list', value: listId }, limit, offset });
    out.push(...pages);
    if (offset + pages.length >= total || pages.length === 0) break;
  }
  return out;
}
