// ============================================================
// Eventbrite → CMS sync engine.
//
// Maps an Eventbrite event to a CMS `event` page + one attendee `mail_list`, and
// upserts each Eventbrite attendee as a `guest` page in the events plugin's
// canonical shape (so its dashboard, QR/kiosk check-in and EDM tooling all apply
// to imported guests). Idempotent: attendees are matched by
// eventbrite_attendee_id and only re-written when Eventbrite reports them changed.
//
// Check-in is one-way: we PULL Eventbrite check-ins in and never delete a local
// check-in. A guest checked in locally but not in Eventbrite is flagged
// `checkin_divergent: 'local_only'` (the Eventbrite API cannot accept a write-back).
// ============================================================

import { checkins, listAllByLect, listGuestsOfList, pointer, type CmsClient, type CmsPage, type CmsPageInput } from './cms';
import type { EbAttendee, EbEvent, EventbriteClient } from './eventbrite';
import { nameOf, refersTo } from './page-ref';
import { getConnection, type Connection } from './connection';

const EB_CHECKIN_MESSAGE = 'checked in via Eventbrite';
const IMPORT_CHUNK = 25;

export interface SyncSummary {
  eventId: number;
  listId: number;
  created: number;
  updated: number;
  skipped: number;
  checkedInImported: number;
  localOnlyCheckins: number;
}

// ── Event + list mapping ────────────────────────────────────────────────────────

/** CMS `event` page for an Eventbrite event (matched by lect.eventbrite_event_id), created if absent. */
export async function upsertEventFromEventbrite(cms: CmsClient, ebEvent: EbEvent, orgId: string): Promise<CmsPage> {
  const existing = await findEventByEbId(cms, ebEvent.id);
  const name = ebEvent.name?.text?.trim() || `Eventbrite event ${ebEvent.id}`;
  const start = ebEvent.start?.local ?? null;
  const end = ebEvent.end?.local ?? null;
  const timezone = ebEvent.start?.timezone ?? null;

  if (existing) {
    await cms.update(existing.id, {
      name,
      start,
      end,
      lect: { eventbrite_event_id: ebEvent.id, eventbrite_org_id: orgId, eventbrite_url: ebEvent.url ?? '', source: 'eventbrite' },
    });
    return existing;
  }
  return cms.create({
    page_type: 'event',
    name,
    start,
    end,
    timezone,
    lect: {
      _type: 'event',
      type: 'event',
      eventbrite_event_id: ebEvent.id,
      eventbrite_org_id: orgId,
      eventbrite_url: ebEvent.url ?? '',
      source: 'eventbrite',
    },
  });
}

export async function findEventByEbId(cms: CmsClient, ebEventId: string): Promise<CmsPage | null> {
  const matches = await listAllByLect(cms, 'event', (lect) => String(lect.eventbrite_event_id ?? '') === ebEventId);
  return matches[0] ?? null;
}

/** Attendee list (mail_list) for an Eventbrite event, matched by lect.eventbrite_event_id, created if absent. */
export async function ensureAttendeeList(cms: CmsClient, eventPage: CmsPage, ebEventId: string): Promise<CmsPage> {
  const lists = await listAllByLect(cms, 'mail_list', (lect) => String(lect.eventbrite_event_id ?? '') === ebEventId);
  const owned = lists.find((list) => refersTo(pointer(list.lect, 'event'), eventPage));
  if (owned) return owned;
  return cms.create({
    page_type: 'mail_list',
    name: 'Eventbrite attendees',
    lect: {
      _type: 'mail_list',
      name: { en: 'Eventbrite attendees' },
      eventbrite_event_id: ebEventId,
      source: 'eventbrite',
      allow_checkin: 'yes',
      _pointers: { event: await cms.refOf(eventPage.id) },
    },
  });
}

// ── Attendee mapping ─────────────────────────────────────────────────────────────

/** An attendee counts as checked-in when Eventbrite says so, or any of its barcodes is used. */
export function attendeeCheckedIn(att: EbAttendee): boolean {
  if (att.checked_in === true) return true;
  return (att.barcodes ?? []).some((barcode) => String(barcode.status ?? '').toLowerCase() === 'used');
}

function rsvpStatus(att: EbAttendee): string {
  if (att.cancelled || att.refunded) return 'declined';
  const status = String(att.status ?? '').toLowerCase();
  if (status && status !== 'attending' && status !== 'checked in') return 'declined';
  return 'confirmed';
}

function attendeeChangeStamp(att: EbAttendee): string {
  const barcodeChanged = (att.barcodes ?? []).map((barcode) => String(barcode.changed ?? '')).filter(Boolean).sort();
  return [att.changed ?? '', barcodeChanged[barcodeChanged.length - 1] ?? ''].filter(Boolean).sort().pop() ?? '';
}

function ebCheckinEntry(att: EbAttendee): Record<string, unknown> {
  const date = (att.barcodes ?? []).map((b) => String(b.changed ?? '')).filter(Boolean).sort().pop()
    || att.changed
    || new Date().toISOString();
  return { status: 'checked-in', date, message: EB_CHECKIN_MESSAGE, source: 'eventbrite' };
}

interface AttendeeScalars {
  name: string;
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  organization: string;
  jobTitle: string;
  plusGuests: string;
  status: string;
}

function attendeeScalars(att: EbAttendee): AttendeeScalars {
  const profile = att.profile ?? {};
  const firstName = (profile.first_name ?? '').trim();
  const lastName = (profile.last_name ?? '').trim();
  const fullName = (profile.name ?? [firstName, lastName].filter(Boolean).join(' ')).trim() || 'Guest';
  const quantity = Number.isFinite(att.quantity) ? Number(att.quantity) : 1;
  return {
    name: fullName,
    firstName: firstName || fullName,
    lastName,
    email: (profile.email ?? '').trim(),
    phone: (profile.cell_phone ?? '').trim(),
    organization: (profile.company ?? '').trim(),
    jobTitle: (profile.job_title ?? '').trim(),
    plusGuests: String(Math.max(quantity - 1, 0)),
    status: rsvpStatus(att),
  };
}

/** Full guest lect for a NEW guest imported from Eventbrite. */
function attendeeToCreateInput(att: EbAttendee, event: CmsPage, list: CmsPage, uuids: boolean): CmsPageInput {
  const s = attendeeScalars(att);
  const checkedIn = attendeeCheckedIn(att);
  const lect: Record<string, unknown> = {
    _type: 'guest',
    name: { en: s.firstName },
    last_name: { en: s.lastName },
    email: s.email,
    phone: s.phone,
    organization: s.organization,
    job_title: s.jobTitle,
    plus_guests: s.plusGuests,
    status: s.status,
    type: 'eventbrite',
    source: 'eventbrite',
    eventbrite_attendee_id: att.id,
    eventbrite_order_id: att.order_id ?? '',
    eventbrite_event_id: att.event_id ?? '',
    eventbrite_barcode: (att.barcodes ?? [])[0]?.barcode ?? '',
    eventbrite_changed: attendeeChangeStamp(att),
    eventbrite_checked_in: checkedIn ? 'yes' : '',
    checkin_divergent: '',
    _pointers: { event: nameOf(event, uuids), mail_list: nameOf(list, uuids) },
  };
  if (checkedIn) lect.checkin = [ebCheckinEntry(att)];
  return { page_type: 'guest', page_id: list.id, name: s.name, lect };
}

// ── Guest upsert ─────────────────────────────────────────────────────────────────

interface UpsertOutcome {
  action: 'update' | 'skip';
  checkedInImported: boolean;
  localOnly: boolean;
}

/**
 * Reconciles one existing guest against its Eventbrite attendee. Only writes when
 * Eventbrite reports the attendee changed since we last stored it, or when we need
 * to import a new Eventbrite check-in / update the divergence flag.
 */
export async function updateGuestFromAttendee(cms: CmsClient, guest: CmsPage, att: EbAttendee): Promise<UpsertOutcome> {
  const s = attendeeScalars(att);
  const ebCheckedIn = attendeeCheckedIn(att);
  const existing = checkins(guest.lect);
  const hasEbCheckin = existing.some((entry) => entry.source === 'eventbrite');
  const hasLocalCheckin = existing.some((entry) => entry.source !== 'eventbrite');
  const importCheckin = ebCheckedIn && !hasEbCheckin;
  const localOnly = !ebCheckedIn && hasLocalCheckin;

  const divergent = localOnly ? 'local_only' : '';
  const stampUnchanged = String(guest.lect.eventbrite_changed ?? '') === attendeeChangeStamp(att) && attendeeChangeStamp(att) !== '';
  const divergentUnchanged = String(guest.lect.checkin_divergent ?? '') === divergent;
  if (stampUnchanged && !importCheckin && divergentUnchanged) {
    return { action: 'skip', checkedInImported: false, localOnly };
  }

  const lect: Record<string, unknown> = {
    name: { en: s.firstName },
    last_name: { en: s.lastName },
    email: s.email,
    phone: s.phone,
    organization: s.organization,
    job_title: s.jobTitle,
    plus_guests: s.plusGuests,
    status: s.status,
    source: 'eventbrite',
    eventbrite_attendee_id: att.id,
    eventbrite_order_id: att.order_id ?? '',
    eventbrite_barcode: (att.barcodes ?? [])[0]?.barcode ?? '',
    eventbrite_changed: attendeeChangeStamp(att),
    eventbrite_checked_in: ebCheckedIn ? 'yes' : '',
    checkin_divergent: divergent,
  };
  // Merge the Eventbrite check-in in WITHOUT dropping local check-ins: a partial
  // lect update replaces the whole `checkin` array, so resend the real rows.
  if (importCheckin) lect.checkin = [...existing, ebCheckinEntry(att)];

  await cms.update(guest.id, { name: s.name, lect });
  return { action: 'update', checkedInImported: importCheckin, localOnly };
}

// ── Orchestration ────────────────────────────────────────────────────────────────

/** Full event sync: ensure event + list mapping, then upsert every (changed) attendee. */
export async function syncEvent(
  cms: CmsClient,
  eb: EventbriteClient,
  connection: Connection,
  ebEventId: string,
  opts: { changedSince?: string } = {},
): Promise<SyncSummary> {
  const ebEvent = await eb.getEvent(ebEventId);
  const eventPage = await upsertEventFromEventbrite(cms, ebEvent, connection.orgId);
  const list = await ensureAttendeeList(cms, eventPage, ebEventId);
  const attendees = await eb.listAttendees(ebEventId, { changedSince: opts.changedSince });

  const summary: SyncSummary = {
    eventId: eventPage.id,
    listId: list.id,
    created: 0,
    updated: 0,
    skipped: 0,
    checkedInImported: 0,
    localOnlyCheckins: 0,
  };

  const existingGuests = await listGuestsOfList(cms, list.id);
  const byAttendeeId = new Map<string, CmsPage>();
  for (const guest of existingGuests) {
    const id = String(guest.lect.eventbrite_attendee_id ?? '');
    if (id) byAttendeeId.set(id, guest);
  }

  const uuids = await cms.takesUuids();
  const toCreate: CmsPageInput[] = [];
  for (const att of attendees) {
    const existing = byAttendeeId.get(att.id);
    if (existing) {
      const outcome = await updateGuestFromAttendee(cms, existing, att);
      if (outcome.action === 'update') summary.updated += 1;
      else summary.skipped += 1;
      if (outcome.checkedInImported) summary.checkedInImported += 1;
      if (outcome.localOnly) summary.localOnlyCheckins += 1;
    } else {
      toCreate.push(attendeeToCreateInput(att, eventPage, list, uuids));
      if (attendeeCheckedIn(att)) summary.checkedInImported += 1;
    }
  }

  for (let i = 0; i < toCreate.length; i += IMPORT_CHUNK) {
    const chunk = toCreate.slice(i, i + IMPORT_CHUNK);
    const { created } = await cms.batchCreate(chunk);
    summary.created += created.length;
  }

  await cms.update(connection.id, { lect: { synced_at: new Date().toISOString() } });
  return summary;
}

/** Single-attendee upsert used by the webhook path (after fetching the attendee's api_url). */
export async function applyAttendee(
  cms: CmsClient,
  eb: EventbriteClient,
  connection: Connection,
  att: EbAttendee,
): Promise<'created' | 'updated' | 'skipped'> {
  const ebEventId = att.event_id;
  if (!ebEventId) return 'skipped';
  const ebEvent = await eb.getEvent(ebEventId);
  const eventPage = await upsertEventFromEventbrite(cms, ebEvent, connection.orgId);
  const list = await ensureAttendeeList(cms, eventPage, ebEventId);

  const guests = await listGuestsOfList(cms, list.id);
  const existing = guests.find((guest) => String(guest.lect.eventbrite_attendee_id ?? '') === att.id);
  if (existing) {
    const outcome = await updateGuestFromAttendee(cms, existing, att);
    return outcome.action === 'update' ? 'updated' : 'skipped';
  }
  const uuids = await cms.takesUuids();
  await cms.create(attendeeToCreateInput(att, eventPage, list, uuids));
  return 'created';
}

/** Cron backstop: re-sync every mapped event of every connection since its last sync. */
export async function syncAllConnections(
  cms: CmsClient,
  makeClient: (token: string) => EventbriteClient,
  getToken: (connectionId: number) => Promise<string | null>,
  connections: Connection[],
): Promise<void> {
  for (const connection of connections) {
    const token = await getToken(connection.id);
    if (!token || !connection.orgId) continue;
    const eb = makeClient(token);
    const changedSince = connection.syncedAt || undefined;
    const events = await eb.listEvents(connection.orgId).catch(() => []);
    const mapped = new Set(
      (await listAllByLect(cms, 'event', (lect) => String(lect.eventbrite_org_id ?? '') === connection.orgId))
        .map((page) => String(page.lect.eventbrite_event_id ?? '')),
    );
    for (const event of events) {
      if (!mapped.has(event.id)) continue;
      await syncEvent(cms, eb, connection, event.id, { changedSince }).catch((error) =>
        console.error(`[eventbrite] cron sync failed for event ${event.id}`, error),
      );
    }
  }
}

export { getConnection };
