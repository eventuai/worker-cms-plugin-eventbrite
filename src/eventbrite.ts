// ============================================================
// Eventbrite v3 API client.
//
// Base https://www.eventbriteapi.com/v3/, bearer-token auth. Read-only for our
// purposes except webhook management — the Eventbrite API cannot write check-in
// / barcode status, so this client deliberately exposes no attendee mutation.
// ============================================================

const API_BASE = 'https://www.eventbriteapi.com/v3';

export class EventbriteApiError extends Error {
  constructor(public status: number, public detail: string, public path = '') {
    super(`Eventbrite API ${path} ${status}: ${detail}`);
    this.name = 'EventbriteApiError';
  }
}

export interface EbOrganization {
  id: string;
  name: string;
}

export interface EbUser {
  id: string;
  name?: string;
  emails?: Array<{ email: string; primary?: boolean }>;
}

export interface EbEvent {
  id: string;
  name?: { text?: string | null };
  start?: { utc?: string | null; timezone?: string | null; local?: string | null };
  end?: { utc?: string | null; local?: string | null };
  url?: string;
  status?: string;
  currency?: string;
}

export interface EbBarcode {
  barcode?: string;
  status?: string;
  checkin_type?: number;
  changed?: string;
}

export interface EbAttendee {
  id: string;
  changed?: string;
  created?: string;
  checked_in?: boolean;
  cancelled?: boolean;
  refunded?: boolean;
  status?: string;
  ticket_class_name?: string;
  quantity?: number;
  order_id?: string;
  event_id?: string;
  barcodes?: EbBarcode[];
  profile?: {
    name?: string;
    first_name?: string;
    last_name?: string;
    email?: string;
    cell_phone?: string;
    company?: string;
    job_title?: string;
  };
}

interface Pagination {
  continuation?: string;
  has_more_items?: boolean;
}

export class EventbriteClient {
  constructor(private token: string, private fetcher: typeof fetch = globalThis.fetch) {}

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const url = path.startsWith('http') ? path : `${API_BASE}${path}`;
    const response = await this.fetcher(url, {
      ...init,
      headers: {
        authorization: `Bearer ${this.token}`,
        ...(init?.body ? { 'content-type': 'application/json' } : {}),
        ...(init?.headers ?? {}),
      },
    });
    if (!response.ok) {
      const detail = await response.text()
        .then((text) => {
          try {
            const body = JSON.parse(text) as { error_description?: string; error?: string };
            return body.error_description || body.error || text.slice(0, 200);
          } catch {
            return text.slice(0, 200) || 'error';
          }
        })
        .catch(() => 'error');
      throw new EventbriteApiError(response.status, detail, path.replace(API_BASE, ''));
    }
    return response.json() as Promise<T>;
  }

  /** Walks a continuation-paginated list endpoint, collecting `key` from each page. */
  private async paginate<T>(path: string, key: string): Promise<T[]> {
    const out: T[] = [];
    let continuation: string | undefined;
    // Bounded by has_more_items; guard with a hard cap so a bad token loop can't run away.
    for (let page = 0; page < 500; page += 1) {
      const sep = path.includes('?') ? '&' : '?';
      const url = continuation ? `${path}${sep}continuation=${encodeURIComponent(continuation)}` : path;
      const body = await this.request<Record<string, unknown> & { pagination?: Pagination }>(url);
      const items = (body[key] as T[] | undefined) ?? [];
      out.push(...items);
      const pagination = body.pagination;
      if (!pagination?.has_more_items || !pagination.continuation) break;
      continuation = pagination.continuation;
    }
    return out;
  }

  getMe(): Promise<EbUser> {
    return this.request<EbUser>('/users/me/');
  }

  listOrganizations(): Promise<EbOrganization[]> {
    return this.paginate<EbOrganization>('/users/me/organizations/', 'organizations');
  }

  listEvents(orgId: string, status = 'live,started,ended'): Promise<EbEvent[]> {
    return this.paginate<EbEvent>(`/organizations/${orgId}/events/?status=${encodeURIComponent(status)}&order_by=start_desc`, 'events');
  }

  getEvent(eventId: string): Promise<EbEvent> {
    return this.request<EbEvent>(`/events/${eventId}/`);
  }

  /** All attendees of an event, optionally only those changed since an ISO8601 UTC time. */
  listAttendees(eventId: string, opts: { changedSince?: string } = {}): Promise<EbAttendee[]> {
    const query = opts.changedSince ? `?changed_since=${encodeURIComponent(opts.changedSince)}` : '';
    return this.paginate<EbAttendee>(`/events/${eventId}/attendees/${query}`, 'attendees');
  }

  /** Fetches a resource by absolute api_url (as delivered in a webhook payload). */
  getResource<T>(apiUrl: string): Promise<T> {
    return this.request<T>(apiUrl);
  }

  listWebhooks(): Promise<Array<{ id: string; endpoint_url: string; actions?: string[] }>> {
    return this.paginate('/webhooks/', 'webhooks');
  }

  async createWebhook(endpointUrl: string, actions: string[], organizationId?: string): Promise<{ id: string }> {
    const body: Record<string, unknown> = { endpoint_url: endpointUrl, actions: actions.join(',') };
    if (organizationId) body.organization_id = organizationId;
    return this.request<{ id: string }>('/webhooks/', { method: 'POST', body: JSON.stringify(body) });
  }

  async deleteWebhook(webhookId: string): Promise<void> {
    await this.request(`/webhooks/${webhookId}/`, { method: 'DELETE' });
  }
}

export function primaryEmail(user: EbUser): string {
  const emails = user.emails ?? [];
  return (emails.find((entry) => entry.primary) ?? emails[0])?.email ?? '';
}
