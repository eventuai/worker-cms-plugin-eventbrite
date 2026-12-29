// An attendee list may name its event by id or by uuid.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CmsClient } from '../src/cms';
import worker from './signed-worker';
import { applyAttendee, ensureAttendeeList, syncEvent } from '../src/sync';
import { cmsDouble, FORMS, page, uuidOf } from './cms-double';

const VIEWS = { fetch: async (input: RequestInfo | URL) => {
  const { pathname } = new URL(input instanceof Request ? input.url : input);
  return readFile(fileURLToPath(new URL(`../views${pathname}`, import.meta.url).href), 'utf8').then((body) => new Response(body), () => new Response('', { status: 404 }));
} } as unknown as Fetcher;
const env = { VIEWS, CMS_URL: 'https://cms.test', PLUGIN_SECRET: 's' };
const plugin = worker as { fetch(request: Request, env: unknown, ctx: unknown): Promise<Response> };
const data = async (path: string) => (await (await plugin.fetch(new Request(`https://eb.test/__plugin/admin/${path}?json=1`, {
  headers: { 'x-plugin-secret': 's', 'x-cms-user': JSON.stringify({ id: '1', role: 'admin' }) },
}), env, { waitUntil() {} })).json() as { data: any }).data;

function setup(ref: (id: number) => string) {
  return cmsDouble([
    page(3, 'eb_connection', { org_id: 'o1', org_name: 'Acme' }),
    page(7, 'event', { eventbrite_event_id: 'e1', eventbrite_org_id: 'o1' }), page(8, 'event', { eventbrite_org_id: 'o2' }),
    page(12, 'mail_list', { eventbrite_event_id: 'e1', _pointers: { event: ref(7) } }), page(13, 'mail_list', { _pointers: { event: ref(8) } }),
    page(34, 'guest', { checkin_divergent: 'local_only', _pointers: { mail_list: ref(12) } }),
    page(36, 'guest', { checkin_divergent: 'local_only', _pointers: { mail_list: ref(13) } }),
  ]);
}
afterEach(() => vi.unstubAllGlobals());

describe.each(FORMS)('pages named by %s', (_name, ref) => {
  it('finds the event’s attendee list, so a sync makes no second one', async () => {
    const cms = setup(ref);
    expect((await ensureAttendeeList(new CmsClient(env), cms.find(7)! as never, 'e1')).id).toBe(12);
    expect(cms.writes).toEqual([]);
  });

  it('reports check-ins of this connection’s events only', async () => {
    setup(ref);
    expect((await data(`${ref(3)}/divergence`)).rows.map((row: { name: string }) => row.name)).toEqual(['guest 34']);
  });
});

it('says so when a connection is unknown', async () => {
  setup(String);
  expect((await data(uuidOf(99))).message).toBe('Unknown connection.');
});

it.each([
  ['uuids on a CMS with uuids', 'https://uuids.test', () => Response.json({ version: 1, modules: ['pages', 'uuids'] }), uuidOf],
  ['ids on an old CMS', 'https://old.test', () => new Response('', { status: 404 }), String],
])('writes %s', async (_name, CMS_URL, protocol, ref) => {
  const cms = cmsDouble([page(3, 'eb_connection'), page(7, 'event', { eventbrite_event_id: 'e1', eventbrite_org_id: 'o1' })], (url) => url.pathname.endsWith('/protocol') ? protocol() : undefined);
  const attendee = (id: string) => ({ id, event_id: 'e1', profile: { first_name: 'Ada', email: `${id}@example.com` } });
  const eventbrite = { getEvent: async () => ({ id: 'e1', name: { text: 'Launch' } }), listAttendees: async () => [attendee('a1')] };
  const connection = { id: 3, orgId: 'o1' };
  const client = new CmsClient({ ...env, CMS_URL });
  await syncEvent(client, eventbrite as never, connection as never, 'e1');
  await applyAttendee(client, eventbrite as never, connection as never, attendee('a2') as never);
  const made = cms.writes.filter(({ method }) => method === 'POST').flatMap(({ body }) => body.pages ?? [body]);
  const guest = { event: ref(7), mail_list: ref(9000) };
  expect(made.map(({ lect }: any) => lect._pointers)).toEqual([{ event: ref(7) }, guest, guest]);
  expect(made.slice(1).map((input: any) => input.page_id)).toEqual([9000, 9000]);
});
