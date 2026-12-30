import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from './signed-worker';
import { CmsClient, checkins, type CmsPage } from '../src/cms';
import { EventbriteClient } from '../src/eventbrite';
import { syncEvent, updateGuestFromAttendee } from '../src/sync';
import { webhookPathToken, type Connection } from '../src/connection';

// ── Test doubles ────────────────────────────────────────────────────────────

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** Node-fs backed VIEWS binding (same pattern as cms-plugin-events tests). */
function views(): Fetcher {
  return {
    async fetch(input: RequestInfo | URL): Promise<Response> {
      const url = typeof input === 'string' ? new URL(input) : input instanceof URL ? input : new URL(input.url);
      try {
        return new Response(await readFile(fileURLToPath(new URL(`../views${url.pathname}`, import.meta.url).href), 'utf8'));
      } catch {
        return new Response('not found', { status: 404 });
      }
    },
  } as Fetcher;
}

interface FakeKV extends KVNamespace {
  map: Map<string, string>;
}

function kv(): FakeKV {
  const map = new Map<string, string>();
  return {
    map,
    get: async (key: string) => map.get(key) ?? null,
    put: async (key: string, value: string) => { map.set(key, value); },
    delete: async (key: string) => { map.delete(key); },
  } as unknown as FakeKV;
}

const SERVICE_TOKEN_SYNC = 'a'.repeat(43);

function tenants(records: Record<string, unknown>): KVNamespace {
  return {
    get: async (key: string) => records[key] ?? null,
    list: async () => ({ keys: Object.keys(records).map((name) => ({ name })), list_complete: true }),
  } as unknown as KVNamespace;
}

/** Minimal in-memory Plugin API page store standing in for {CMS_URL}/__cms/*. */
function cmsStore() {
  const pages = new Map<number, CmsPage>();
  let nextId = 1;

  function create(input: Record<string, any>): CmsPage {
    const id = nextId++;
    const lect: Record<string, unknown> = { ...(input.lect ?? {}) };
    // The host seeds every blueprint block (incl. checkin) with one empty row on
    // guest create; emulate it so checkins() filtering is exercised.
    if (input.page_type === 'guest' && !('checkin' in lect)) lect.checkin = [{}];
    const page = {
      id, uuid: `u${id}`, page_type: input.page_type ?? null, name: input.name ?? '', slug: input.slug ?? '',
      weight: input.weight ?? 0, start: input.start ?? null, end: input.end ?? null, timezone: input.timezone ?? null,
      page_id: input.page_id ?? null, created_at: '', updated_at: '', lect,
    } as CmsPage;
    pages.set(id, page);
    return page;
  }

  const calls: Array<{ call: string; token: string | null }> = [];

  async function handle(url: URL, method: string, body: any, headers = new Headers()): Promise<Response> {
    const path = url.pathname;
    calls.push({ call: `${method} ${path}`, token: headers.get('x-cms-service-token') });
    const byId = path.match(/^\/__cms\/pages\/(\d+)$/);

    if (path === '/__cms/pages' && method === 'GET') {
      const pageType = url.searchParams.get('page_type');
      const pointerKey = url.searchParams.get('pointer_key');
      const pointerValue = url.searchParams.get('pointer_value');
      const limit = Number(url.searchParams.get('limit') ?? '50');
      const offset = Number(url.searchParams.get('offset') ?? '0');
      let list = [...pages.values()].filter((page) => page.page_type === pageType);
      if (pointerKey && pointerValue != null) {
        list = list.filter((page) => String((page.lect as any)?._pointers?.[pointerKey] ?? '') === pointerValue);
      }
      return json({ pages: list.slice(offset, offset + limit), total: list.length });
    }
    if (path === '/__cms/pages' && method === 'POST') return json({ page: create(body) });
    if (path === '/__cms/pages/batch' && method === 'POST') {
      return json({ created: (body.pages ?? []).map(create), errors: [] });
    }
    if (byId && method === 'GET') {
      const page = pages.get(Number(byId[1]));
      return page ? json({ page }) : json({ error: 'not_found' }, 404);
    }
    if (byId && method === 'PUT') {
      const page = pages.get(Number(byId[1]));
      if (!page) return json({ error: 'not_found' }, 404);
      if (body.name != null) page.name = body.name;
      if (body.start !== undefined) page.start = body.start;
      if (body.end !== undefined) page.end = body.end;
      if (body.lect) page.lect = { ...page.lect, ...body.lect }; // shallow merge (arrays replaced), like the host
      return json({ page });
    }
    if (byId && method === 'DELETE') { pages.delete(Number(byId[1])); return json({ ok: true }); }
    if (path.endsWith('/protocol')) return json({ version: 1, modules: [], security: { version: 1, capabilities: ['scoped-service-identity'] } });
    return json({ error: `unhandled ${method} ${path}` }, 500);
  }

  return { pages, handle, create, calls };
}

interface EbConfig {
  user?: unknown;
  orgs?: Array<{ id: string; name: string }>;
  events?: Array<Record<string, unknown>>;
  attendees?: Record<string, Array<Record<string, unknown>>>;
}

function ebStore(cfg: EbConfig) {
  async function handle(url: URL, method: string): Promise<Response> {
    const p = url.pathname;
    if (p === '/v3/users/me/') return json(cfg.user ?? { id: 'u1' });
    if (p === '/v3/users/me/organizations/') return json({ organizations: cfg.orgs ?? [], pagination: { has_more_items: false } });
    if (/^\/v3\/organizations\/[^/]+\/events\/$/.test(p)) return json({ events: cfg.events ?? [], pagination: { has_more_items: false } });

    const attendee = p.match(/^\/v3\/events\/([^/]+)\/attendees\/([^/]+)\/$/);
    if (attendee) {
      const found = (cfg.attendees?.[attendee[1]] ?? []).find((a) => a.id === attendee[2]);
      return json(found ?? { id: attendee[2], event_id: attendee[1] });
    }
    const attendees = p.match(/^\/v3\/events\/([^/]+)\/attendees\/$/);
    if (attendees) {
      const changed = url.searchParams.get('changed_since');
      let list = cfg.attendees?.[attendees[1]] ?? [];
      if (changed) list = list.filter((a) => String(a.changed ?? '') >= changed);
      return json({ attendees: list, pagination: { has_more_items: false } });
    }
    const event = p.match(/^\/v3\/events\/([^/]+)\/$/);
    if (event) return json((cfg.events ?? []).find((e) => e.id === event[1]) ?? { id: event[1] });

    if (p === '/v3/webhooks/' && method === 'POST') return json({ id: 'wh_1' });
    if (/^\/v3\/webhooks\/[^/]+\/$/.test(p) && method === 'DELETE') return json({});
    return json({ error_description: `unhandled ${p}` }, 404);
  }
  return { handle };
}

function stubFetch(cms: ReturnType<typeof cmsStore>, eb: ReturnType<typeof ebStore>): void {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(href);
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (url.hostname.includes('eventbriteapi.com')) return eb.handle(url, method);
    if (url.pathname.startsWith('/__cms')) return cms.handle(url, method, body, new Headers(init?.headers));
    throw new Error(`unexpected fetch ${href}`);
  });
}

function env(overrides: Record<string, unknown> = {}) {
  return { VIEWS: views(), ...overrides } as any;
}

function guestPages(cms: ReturnType<typeof cmsStore>): CmsPage[] {
  return [...cms.pages.values()].filter((page) => page.page_type === 'guest');
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

// ── Tests ────────────────────────────────────────────────────────────────────

describe('plugin contract', () => {
  it('serves the manifest without a secret and declares cross-plugin write access', async () => {
    const response = await worker.fetch(new Request('https://eb.test/__plugin/manifest'), env());
    const manifest = await response.json() as any;
    expect(manifest.id).toBe('eventbrite');
    expect(manifest.contentTypes.writeTypes).toEqual(expect.arrayContaining(['event', 'mail_list', 'guest']));
    expect(manifest.contentTypes.blueprint.eb_connection).toBeDefined();
    expect(manifest.contentTypes.blueprint.guest).toBeUndefined(); // must NOT redeclare the events plugin's guest
  });

  it('rejects admin calls without the plugin secret', async () => {
    const response = await worker.fetch(
      new Request('https://eb.test/__plugin/admin', { method: 'GET' }),
      env({ PLUGIN_SECRET: 'shhh', CMS_URL: 'https://cms.test' }),
    );
    expect(response.status).toBe(403);
  });
});

describe('connect flow', () => {
  it('validates the token, stores a connection + KV token, and registers a webhook', async () => {
    const cms = cmsStore();
    stubFetch(cms, ebStore({ orgs: [{ id: 'o1', name: 'Acme Events' }] }));
    const tokens = kv();

    const response = await worker.fetch(
      new Request('https://eb.test/__plugin/admin/connect', {
        method: 'POST',
        headers: { 'x-plugin-secret': 's' },
        body: new URLSearchParams({ token: 'private-token' }),
      }),
      env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 's', PUBLIC_BASE_URL: 'https://eb.pub', EB_TOKENS: tokens }),
    );

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toContain('/admin/plugins/eventbrite/1');

    const connection = [...cms.pages.values()].find((page) => page.page_type === 'eb_connection')!;
    expect(connection.lect.org_id).toBe('o1');
    expect(connection.lect.webhook_id).toBe('wh_1');
    expect(tokens.map.get('token:1')).toBe('private-token');
  });
});

describe('syncEvent', () => {
  const connection: Connection = { id: 0, name: 'Acme', orgId: 'o1', orgName: 'Acme', webhookId: '', syncedAt: '' };

  function setup() {
    const cms = cmsStore();
    const conn = cms.create({ page_type: 'eb_connection', name: 'Acme', lect: { org_id: 'o1' } });
    const eb = ebStore({
      events: [{ id: 'e1', name: { text: 'Launch Party' }, start: { local: '2026-08-01T18:00', timezone: 'Asia/Hong_Kong' } }],
      attendees: {
        e1: [
          { id: 'a1', changed: '2026-07-01T00:00:00Z', event_id: 'e1', checked_in: false, quantity: 1, status: 'Attending', profile: { name: 'Ann Lee', first_name: 'Ann', last_name: 'Lee', email: 'ann@x.com' } },
          { id: 'a2', changed: '2026-07-02T00:00:00Z', event_id: 'e1', checked_in: true, quantity: 2, status: 'Checked In', profile: { name: 'Bob Ng', first_name: 'Bob', last_name: 'Ng', email: 'bob@x.com' } },
        ],
      },
    });
    stubFetch(cms, eb);
    return { cms, connection: { ...connection, id: conn.id } };
  }

  it('creates a CMS event + attendee list and imports attendees as guests', async () => {
    const { cms, connection } = setup();
    const client = new CmsClient({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 's' });
    const summary = await syncEvent(client, new EventbriteClient('t'), connection, 'e1');

    expect(summary.created).toBe(2);
    const guests = guestPages(cms);
    expect(guests).toHaveLength(2);

    const list = [...cms.pages.values()].find((page) => page.page_type === 'mail_list')!;
    const event = [...cms.pages.values()].find((page) => page.page_type === 'event')!;
    for (const guest of guests) {
      expect(guest.page_id).toBe(list.id);
      expect((guest.lect as any)._pointers).toEqual({ event: String(event.id), mail_list: String(list.id) });
    }

    const bob = guests.find((g) => (g.lect as any).eventbrite_attendee_id === 'a2')!;
    expect(checkins(bob.lect)).toHaveLength(1);
    expect((bob.lect as any).eventbrite_checked_in).toBe('yes');
    expect((bob.lect as any).plus_guests).toBe('1');

    const ann = guests.find((g) => (g.lect as any).eventbrite_attendee_id === 'a1')!;
    expect(checkins(ann.lect)).toHaveLength(0); // seeded empty row is ignored
    expect(summary.checkedInImported).toBe(1);
  });

  it('is idempotent — a re-sync of unchanged attendees writes nothing', async () => {
    const { cms, connection } = setup();
    const client = new CmsClient({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 's' });
    await syncEvent(client, new EventbriteClient('t'), connection, 'e1');
    const summary = await syncEvent(client, new EventbriteClient('t'), connection, 'e1');

    expect(summary.created).toBe(0);
    expect(summary.updated).toBe(0);
    expect(summary.skipped).toBe(2);
    expect(guestPages(cms)).toHaveLength(2);
  });
});

describe('check-in divergence', () => {
  it('flags a locally checked-in guest that Eventbrite has not checked in, without dropping the local check-in', async () => {
    const cms = cmsStore();
    stubFetch(cms, ebStore({}));
    const client = new CmsClient({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 's' });

    const guest = cms.create({
      page_type: 'guest', name: 'Cara', page_id: 9,
      lect: {
        eventbrite_attendee_id: 'a9', eventbrite_changed: '2026-06-01T00:00:00Z',
        checkin: [{ status: 'checked-in', date: '2026-07-05T00:00:00Z', message: 'kiosk' }],
        _pointers: { event: '1', mail_list: '9' },
      },
    });

    const outcome = await updateGuestFromAttendee(client, guest, { id: 'a9', changed: '2026-07-06T00:00:00Z', checked_in: false });
    expect(outcome.localOnly).toBe(true);

    const stored = cms.pages.get(guest.id)!;
    expect((stored.lect as any).checkin_divergent).toBe('local_only');
    expect(checkins(stored.lect)).toHaveLength(1); // local check-in preserved
    expect((checkins(stored.lect)[0] as any).message).toBe('kiosk');
  });
});

describe('webhook', () => {
  function setupConnection(cms: ReturnType<typeof cmsStore>, tokens: FakeKV) {
    const conn = cms.create({ page_type: 'eb_connection', name: 'Acme', lect: { org_id: 'o1' } });
    tokens.map.set(`token:${conn.id}`, 'eb-token');
    return conn.id;
  }

  it('rejects a bad path token', async () => {
    const response = await worker.fetch(
      new Request('https://eb.test/webhook/1/deadbeef', { method: 'POST', body: '{}' }),
      env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 's', EB_TOKENS: kv() }),
    );
    expect(response.status).toBe(403);
  });

  async function checkIn(overrides: Record<string, unknown>) {
    const cms = cmsStore();
    const tokens = kv();
    const connId = setupConnection(cms, tokens);
    stubFetch(cms, ebStore({
      events: [{ id: 'e1', name: { text: 'Launch Party' }, start: { local: '2026-08-01T18:00' } }],
      attendees: { e1: [{ id: 'a1', event_id: 'e1', changed: '2026-07-06T00:00:00Z', checked_in: true, quantity: 1, profile: { name: 'Dee', first_name: 'Dee', email: 'dee@x.com' } }] },
    }));

    const token = await webhookPathToken('s', connId);
    const response = await worker.fetch(
      new Request(`https://eb.test/webhook/${connId}/${token}`, {
        method: 'POST',
        body: JSON.stringify({ api_url: 'https://www.eventbriteapi.com/v3/events/e1/attendees/a1/', config: { action: 'attendee.checked_in' } }),
      }),
      env({ CMS_URL: 'https://cms.test', PLUGIN_SECRET: 's', EB_TOKENS: tokens, ...overrides }),
    );
    return { cms, response };
  }

  it('fetches the referenced attendee and upserts a guest on a valid call', async () => {
    const { cms, response } = await checkIn({ SERVICE_TOKEN_SYNC });
    expect(response.status).toBe(200);
    const guests = guestPages(cms);
    expect(guests).toHaveLength(1);
    expect((guests[0].lect as any).eventbrite_attendee_id).toBe('a1');
    expect(checkins(guests[0].lect)).toHaveLength(1);
    // The CMS refuses the token on a plain read, and any write without it.
    expect(cms.calls.filter(({ call }) => !call.startsWith('GET')).length).toBeGreaterThan(0);
    for (const { call, token } of cms.calls) expect(token, call).toBe(call.startsWith('GET') ? null : SERVICE_TOKEN_SYNC);
  });

  it('writes nothing without a service token', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { cms, response } = await checkIn({});
    expect(response.status).toBe(500);
    expect(guestPages(cms)).toEqual([]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('SERVICE_TOKEN_SYNC is missing'));
  });
});

describe('scheduled sync', () => {
  it('gives each CMS only its own token, and skips one without', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const own = 'b'.repeat(43);
    const TENANTS = tenants({
      'tenant:https://one.test': { secret: 's1', vars: { SERVICE_TOKEN_SYNC: own } },
      'tenant:https://two.test': { secret: 's2' },
    });
    const sent: Array<[string, string | null]> = [];
    const cms = cmsStore();
    cms.create({ page_type: 'eb_connection', name: 'Acme', lect: { org_id: 'o1' } });
    cms.create({ page_type: 'event', name: 'Launch', lect: { eventbrite_event_id: 'e1', eventbrite_org_id: 'o1' } });
    const eb = ebStore({ events: [{ id: 'e1', name: { text: 'Launch' } }], attendees: { e1: [] } });
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const method = init?.method ?? 'GET';
      if (url.hostname.includes('eventbriteapi.com')) return eb.handle(url, method);
      const headers = new Headers(init?.headers);
      if (method !== 'GET') sent.push([url.origin, headers.get('x-cms-service-token')]);
      return cms.handle(url, method, init?.body ? JSON.parse(String(init.body)) : undefined, headers);
    });
    const EB_TOKENS = kv();
    EB_TOKENS.get = (async () => 'eb-token') as never;
    const work: Promise<unknown>[] = [];
    // The Worker's own secret is for the CMS in its settings, so neither tenant may get it.
    await worker.scheduled({} as ScheduledController, env({ TENANTS, EB_TOKENS, SERVICE_TOKEN_SYNC }), { waitUntil: (job: Promise<unknown>) => work.push(job) } as unknown as ExecutionContext);
    await Promise.all(work);

    expect(sent.length).toBeGreaterThan(0);
    expect(new Set(sent.map(String))).toEqual(new Set([`https://one.test,${own}`]));
    expect(log).toHaveBeenCalledWith(expect.stringContaining('https://two.test'), expect.objectContaining({ name: 'JobTokenError' }));
  });
});
