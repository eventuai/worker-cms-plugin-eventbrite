# cms-plugin-eventbrite

A Cloudflare Worker plugin for the LionRock Workers CMS that connects an
**Eventbrite** account and mirrors its attendees into the CMS **events / RSVP**
plugin ([`cms-plugin-events`](../cms-plugin-events)) as guests — so the existing
event dashboard, guest lists, QR / kiosk check-in and EDM tooling all work on
Eventbrite attendees with no extra UI.

## What it does

- **Connect** an Eventbrite account with a private API token (stored server-side
  in KV, never in a page).
- **Import / sync** an Eventbrite event → a CMS `event` page + one
  `mail_list` ("Eventbrite attendees"), and every attendee → a `guest` page in
  the events plugin's canonical shape.
- **Pull check-ins** from Eventbrite into our system in real time (webhook) and
  on a 15-minute backstop poll.
- **Flag divergence**: guests checked in *locally* (QR / kiosk / admin) but not
  in Eventbrite are surfaced on a report so you can reconcile them.

## The one hard limitation: check-in is one-way

The Eventbrite public API is **read-only for check-in / barcode status** — there
is no endpoint to push a check-in *back* into Eventbrite (confirmed by Eventbrite
staff; attendees are `GET`-only in the API). So:

| Direction | Supported? |
| --- | --- |
| Eventbrite check-in → our system | ✅ webhook (`attendee.checked_in`) + poll |
| Attendee import (Eventbrite → guests) | ✅ |
| Our check-in (QR/kiosk) → Eventbrite | ❌ **impossible via the API** |

Local check-ins stay local. A guest checked in here but not in Eventbrite is
tagged `lect.checkin_divergent = 'local_only'` and listed under
**Local-only check-ins** on the connection page; mark those in Eventbrite by hand
if you need the two sides to match.

## How it fits together

```
Eventbrite  ──webhook──▶  this Worker  ──Plugin API write──▶  CMS (event/mail_list/guest pages)
   ▲  API GET (attendees) ─┘                                     ▲
   └──────────── poll (cron, changed_since) ───────────┘   events plugin reads/renders them
```

- Host proxies `/admin/plugins/eventbrite/<rest>` → this Worker's
  `/__plugin/admin/<rest>` (with `x-cms-signature` + `x-cms-user`).
- This Worker reads/writes pages via the host Plugin API at `{CMS_URL}/__cms/*`.
- Eventbrite attendee → `guest` lect carries `eventbrite_attendee_id` (the
  idempotency key), `eventbrite_order_id`, `eventbrite_barcode`,
  `eventbrite_changed`, `eventbrite_checked_in`, `source: 'eventbrite'`.

## Requirements

- **The events plugin (`cms-plugin-events`) must be installed** in the same CMS —
  this plugin writes its `event` / `mail_list` / `guest` page types.
- This plugin declares those as `contentTypes.writeTypes` / `readTypes` in
  `manifest.json`. **An admin must approve read + write for `event`, `mail_list`
  and `guest`** in the CMS admin (Plugins → this plugin → page-type approvals),
  the same mechanism the events plugin uses for `contact`. Without approval every
  write returns `403 forbidden_page_type`.
- Approve **See real names and contact details** for `guest` too (`reveal:guest`),
  and give whoever reads the check-in report the `pii:reveal` permission. Without
  them the report shows guests as `***`. Syncing works either way: names and emails
  come from Eventbrite.

## Setup

1. **Create a KV namespace** and put its id in `wrangler.toml` under
   `[[kv_namespaces]] binding = "EB_TOKENS"`:
   ```
   wrangler kv namespace create EB_TOKENS
   ```
2. **Secrets & vars** (`wrangler secret put` / `[vars]`):
   - `PLUGIN_SECRET` — this plugin's dedicated shared secret (matches the value
     shown in the CMS admin for this plugin). Also signs the webhook path token.
   - `CMS_URL` — base URL of the CMS Worker (e.g. `https://cms.eventuai.com`).
   - `PUBLIC_BASE_URL` — public origin of *this* Worker, so Eventbrite can call
     the webhook back. Optional: without it, real-time webhooks are skipped and
     only the 15-minute poll syncs.
3. **Host registration** — register the deployed HTTPS Worker URL under
   **Admin → Plugins → Register plugin**, set this plugin's dedicated shared
   secret, and approve the page-type access above. The manifest is `trusted-ui`
   + `autoTenant`; Connect enrolls the Worker into its `TENANTS` KV record.
4. **Deploy**: `npm run deploy`.
5. In the CMS admin, open **Eventbrite**, paste a private token
   (Eventbrite → Account Settings → Developer → API Keys → your private token),
   and **Connect**. Then **Import** an event.

## Service token

The 15-minute sync and the webhook runs with no signed-in user. The manifest requires `scoped-service-identity`,
so the CMS refuses every write that has neither a proven user nor a service token.
Issue one grant for each CMS (job `sync`), as described in `docs/plugin-service-grants.md`
of the CMS:

- `actions`: `page-create`, `page-update`, `page-publish` (for event dates; the plugin
  cannot publish pages)
- `types` and `wholeTypes`: `event`, `mail_list`, `guest`, `eb_connection`

If the CMS charges credits for creating a guest, it refuses the sync's new guests: a
job has no user to charge.

Keep the token with the CMS it belongs to:

- A CMS enrolled in `TENANTS`: add `SERVICE_TOKEN_SYNC` to `vars` in the KV record
  `tenant:<CMS origin>`, and leave the rest of the record as it is.
- A single CMS set with `CMS_URL`: `wrangler secret put SERVICE_TOKEN_SYNC`. The Worker never
  uses this secret for a CMS in `TENANTS`.

Without the token neither writes anything (the webhook answers 500), and the Worker log names `SERVICE_TOKEN_SYNC`. Install the grant, the
token and this version of the plugin together: the CMS takes the token only once it
has seen this manifest, and refuses unproven writes from then on. It then also checks
the CMS role of signed-in users: importing an event needs `content:write` and
`content:publish`, because it sets the dates.

## Local development

Run all three Workers (`cms`, `cms-plugin-events`, this one) with
`wrangler dev`. In `.dev.vars` (copy from `.dev.vars.example`) set `CMS_URL` to
your local CMS (`http://localhost:8787`) and `PLUGIN_SECRET` to match the CMS's
`.dev.vars` value for this plugin. For webhooks locally, point a tunnel
(e.g. `cloudflared`) at this Worker and set `PUBLIC_BASE_URL` to the tunnel URL.

## Testing

```
npm run typecheck   # tsc --noEmit
npm test            # vitest — mocks both {CMS_URL}/__cms/* and the Eventbrite API
```

The suite covers: manifest + secret gate, the connect flow (token validation,
connection + KV token, webhook registration), attendee → guest upsert (correct
`page_id` + `_pointers`, check-in import), idempotent re-sync, local-only
divergence flagging, and the webhook path-token gate + fetch-and-upsert.

## API surface used (Eventbrite v3, `https://www.eventbriteapi.com/v3/`)

`GET /users/me/`, `GET /users/me/organizations/`,
`GET /organizations/{id}/events/`, `GET /events/{id}/`,
`GET /events/{id}/attendees/?changed_since=…` (continuation paging),
`POST /webhooks/`, `DELETE /webhooks/{id}/`. All bearer-token authenticated.

## Out of scope (v1)

- Pushing check-ins back to Eventbrite (API-impossible).
- Full OAuth app flow (private token only).
- Per-ticket-class guest lists (one attendee list per event).
- Writing RSVPs / orders back to Eventbrite.

## Self-host next to the CMS (workerd)

For a self-hosted CMS, running the plugin on the same server removes the
internet round trip on every `/__cms/*` call. [`scripts/build-workerd.mjs`](scripts/build-workerd.mjs)
bundles the worker and writes a standalone `config.capnp` from
[`wrangler.selfhost.toml`](wrangler.selfhost.toml) (Node and Miniflare run only
while building; add `--no-bundle` to reuse the last bundle), and
[`scripts/workerd.sh`](scripts/workerd.sh) keeps plain workerd running.

```bash
npm ci
npm run selfhost:build   # bundle + write config.capnp (private, gitignored)
npm run selfhost         # serve on 127.0.0.1:8802, cron socket on 127.0.0.1:8803
```

`HOST`, `PORT` and `CRON_PORT` go in `.env`; secrets (`PLUGIN_SECRET` (if using single-tenant fallback)) in `.dev.vars`.
Regenerate with `npm run selfhost:build` after any code, config or secret change,
then restart (or `kill -USR2` the script to restart workerd in place). Local
state lives in `.wrangler/state/v3`; back it up.

1. **Reach the plugin from the CMS.** Register it in Admin → Plugins as
   `http://localhost:8802` (and add `localhost:8802=host.docker.internal:8802`
   to the CMS's `LOCAL_PLUGIN_ROUTES`, with `HOST=172.17.0.1` in `.env`), or
   serve it behind HTTPS on a public hostname.
2. **Move the tenant record; keep its `signKey`.** Re-enrolling mints a new `signKey`, which breaks already-minted signed links. Copy the existing record instead, with workerd stopped:

   ```bash
   # where Cloudflare credentials are available, using wrangler.toml:
   npx wrangler kv key get --remote --binding TENANTS "tenant:https://cms.example.com" > tenant.json
   # on the server:
   npx wrangler kv key put --local -c wrangler.selfhost.toml --binding TENANTS \
     "tenant:https://cms.example.com" "$(cat tenant.json)" && rm tenant.json
   ```
3. **Call the CMS directly.** Put the CMS's public origin and its local
   listening address in `.env`, then regenerate:

   ```bash
   CMS_ORIGIN=https://cms.example.com
   CMS_LOCAL_ADDRESS=127.0.0.1:8787
   ```

   Calls to that origin then go straight to the local port with
   `CF-Connecting-IP: 127.0.0.1`.
4. **Keep it running**, for example with systemd:

   ```ini
   [Service]
   WorkingDirectory=/var/www/worker-cms-plugins/eventbrite
   EnvironmentFile=/var/www/worker-cms-plugins/eventbrite/.env
   Environment=CRON_SECONDS=60
   ExecStart=/var/www/worker-cms-plugins/eventbrite/scripts/workerd.sh
   Restart=always
   ```

Differences from Cloudflare:

- **Backstop poll**: set `CRON_SECONDS=900` for `scripts/workerd.sh` to fire the cron socket.
- **Eventbrite webhooks (`PUBLIC_BASE_URL`)** still need a public hostname pointing at this port.
- **`EB_TOKENS` KV** persists in `.wrangler/state/v3`; back it up alongside `TENANTS`.
- **Outbound fetches reach public addresses only**, apart from the `CMS_LOCAL_ADDRESS` route.
