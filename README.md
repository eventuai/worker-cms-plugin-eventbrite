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
  `/__plugin/admin/<rest>` (with `x-plugin-secret` + `x-cms-user`).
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
3. **Host wiring** — in `cms/wrangler.toml`:
   ```toml
   [[services]]
   binding = "PLUGIN_EVENTBRITE"
   service = "worker-cms-plugin-eventbrite"
   ```
   and add `PLUGIN_EVENTBRITE` to the `PLUGINS` var. Register the plugin in the
   CMS admin and set its shared secret, then approve the page-type access above.
4. **Deploy**: `npm run deploy`.
5. In the CMS admin, open **Eventbrite**, paste a private token
   (Eventbrite → Account Settings → Developer → API Keys → your private token),
   and **Connect**. Then **Import** an event.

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
