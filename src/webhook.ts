// ============================================================
// Eventbrite webhook processing.
//
// Eventbrite POSTs { api_url, config: { action } } and expects a fast 2xx. It
// does NOT sign the payload, so the caller is authenticated purely by the HMAC
// path token (verified in index.ts). Here we fetch the referenced resource with
// the connection's token and feed it through the sync engine.
// ============================================================

import type { CmsClient } from './cms';
import type { Connection } from './connection';
import type { EbAttendee, EbEvent, EventbriteClient } from './eventbrite';
import { applyAttendee, ensureAttendeeList, upsertEventFromEventbrite } from './sync';

/** Webhook actions this plugin registers with Eventbrite. */
export const WEBHOOK_ACTIONS = [
  'attendee.updated',
  'attendee.checked_in',
  'attendee.checked_out',
  'order.placed',
  'order.refunded',
  'event.updated',
];

export interface WebhookPayload {
  api_url?: string;
  config?: { action?: string };
}

interface EbOrder {
  id: string;
  event_id?: string;
  attendees?: EbAttendee[];
}

export async function processWebhook(
  cms: CmsClient,
  eb: EventbriteClient,
  connection: Connection,
  payload: WebhookPayload,
): Promise<void> {
  const action = payload.config?.action ?? '';
  const apiUrl = payload.api_url ?? '';
  if (!apiUrl) return;

  if (action.startsWith('attendee.')) {
    const attendee = await eb.getResource<EbAttendee>(apiUrl);
    await applyAttendee(cms, eb, connection, attendee);
    return;
  }

  if (action.startsWith('order.')) {
    // Fetch the order with its attendees expanded and upsert each one.
    const sep = apiUrl.includes('?') ? '&' : '?';
    const order = await eb.getResource<EbOrder>(`${apiUrl}${sep}expand=attendees`);
    for (const attendee of order.attendees ?? []) {
      await applyAttendee(cms, eb, connection, { ...attendee, event_id: attendee.event_id ?? order.event_id });
    }
    return;
  }

  if (action.startsWith('event.')) {
    const event = await eb.getResource<EbEvent>(apiUrl);
    const eventPage = await upsertEventFromEventbrite(cms, event, connection.orgId);
    await ensureAttendeeList(cms, eventPage, event.id);
    return;
  }
}
