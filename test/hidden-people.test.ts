import { afterEach, expect, it, vi } from 'vitest';
import worker from './signed-worker';
import MANIFEST from '../src/manifest.json';

const plugin = worker as unknown as { fetch(request: Request, env: unknown, ctx: unknown): Promise<Response> };
const page = (id: number, page_type: string, name: string, lect: Record<string, unknown>) =>
  ({ id, uuid: `u${id}`, page_type, name, slug: name.toLowerCase().replace(/\s+/g, '-'), weight: 0, start: null, end: null, page_id: 10, created_at: '', updated_at: '', lect });

afterEach(() => vi.unstubAllGlobals());

/** The check-in report as `user` reads it, from a CMS that hides guests as the real one does. */
async function report(user: Record<string, unknown>, approved: boolean) {
  const calls: Array<{ path: string; headers: Headers; redirect?: string }> = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    calls.push({ path: url.pathname, headers, redirect: init?.redirect });
    const partial = headers.get('x-mask-style') === 'partial';
    const shown = approved && !partial;
    const pages = [
      page(1, 'eb_connection', 'Main', { org_id: 'o1' }),
      page(10, 'event', 'Gala', { eventbrite_org_id: 'o1' }),
      page(11, 'mail_list', 'Eventbrite', { _pointers: { event: '10' } }),
      page(12, 'guest', shown ? 'Ada Lee' : partial ? 'A*** L***e' : '***', {
        email: shown ? 'ada@example.test' : partial ? 'a***a@ex***e.test' : '***', checkin_divergent: 'local_only', _pointers: { mail_list: '11', event: '10' },
      }),
    ];
    if (!shown) pages[3].slug = '***';
    const id = url.pathname.match(/\/pages\/(\d+)$/)?.[1];
    if (id) return Response.json({ page: pages.find((entry) => entry.id === Number(id)) });
    const found = pages.filter((entry) => entry.page_type === url.searchParams.get('page_type'));
    return Response.json({ pages: found, total: found.length });
  });
  const response = await plugin.fetch(new Request('https://plugin.test/__plugin/admin/1/divergence', {
    headers: { 'x-plugin-secret': 's', 'x-cms-user': JSON.stringify({ id: '7', role: 'admin', acting_token: 'signed', ...user }) },
  }), { CMS_URL: 'https://cms.test', PLUGIN_SECRET: 's' }, { waitUntil() {} });
  expect(response.status).toBe(200);
  const body = await response.json() as { needsRevealApproval: boolean; rows: Array<{ name: string; email: string }> };
  return { ...body, calls };
}

it('asks to see guests, and shows them to someone who may', async () => {
  expect(MANIFEST.capabilities).toEqual(['reveal:guest']);
  const { rows, needsRevealApproval, calls } = await report({ pii_reveal: true }, true);
  expect(rows).toMatchObject([{ name: 'Ada Lee', email: 'ada@example.test' }]);
  expect(needsRevealApproval).toBe(false);
  for (const { headers, redirect } of calls) {
    expect([headers.get('x-acting-user-id'), headers.get('x-acting-user-token'), headers.get('x-mask-style'), redirect]).toEqual(['7', 'signed', null, 'manual']);
  }
});

it('says when the approval is missing, but not to someone who may not see guests anyway', async () => {
  expect(await report({ pii_reveal: true }, false)).toMatchObject({ needsRevealApproval: true, rows: [{ name: '***' }] });
  expect(await report({ pii_reveal: false }, true)).toMatchObject({ needsRevealApproval: false, rows: [{ name: 'A*** L***e' }] });
});
