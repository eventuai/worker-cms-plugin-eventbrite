export interface EventbriteAccess {
  canView: boolean;
  canManage: boolean;
}

/**
 * The signed-in CMS user's id from the forwarded `x-cms-user` summary, echoed
 * back to the host on writes (x-acting-user-id) so credit costs land on them.
 */
export function cmsUserId(request: Request): string | null {
  const raw = request.headers.get('x-cms-user');
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { id?: unknown };
    if (typeof parsed.id === 'string' && parsed.id.trim()) return parsed.id.trim();
    if (typeof parsed.id === 'number' && Number.isFinite(parsed.id)) return String(parsed.id);
    return null;
  } catch {
    return null;
  }
}

/** The host's signed proof of who is signed in, and whether they may see personal data (`pii:reveal`). */
export function cmsUserProof(request: Request): { token: string | null; canRevealPii: boolean } {
  try {
    const user = JSON.parse(request.headers.get('x-cms-user') ?? 'null') as { acting_token?: unknown; pii_reveal?: unknown } | null;
    return { token: typeof user?.acting_token === 'string' ? user.acting_token : null, canRevealPii: user?.pii_reveal === true };
  } catch {
    return { token: null, canRevealPii: false };
  }
}

export function eventbriteAccessForRequest(request: Request): EventbriteAccess {
  const raw = request.headers.get('x-cms-user');
  // Direct secret-authenticated calls (tests, local tooling) predate x-cms-user
  // forwarding — treat those as trusted full access.
  if (!raw) return { canView: true, canManage: true };

  let roles: string[] = [];
  let permissions: string[] = [];
  try {
    const parsed = JSON.parse(raw) as { role?: unknown; permissions?: unknown };
    if (typeof parsed.role === 'string') {
      roles = parsed.role.split(',').map((role) => role.trim().toLowerCase()).filter(Boolean);
    }
    if (Array.isArray(parsed.permissions)) {
      permissions = parsed.permissions
        .filter((permission): permission is string => typeof permission === 'string')
        .map((permission) => permission.trim().toLowerCase());
    } else if (typeof parsed.permissions === 'string') {
      permissions = parsed.permissions.split(',').map((permission) => permission.trim().toLowerCase()).filter(Boolean);
    }
  } catch {
    return { canView: false, canManage: false };
  }

  if (roles.includes('admin') || roles.includes('editor')) return { canView: true, canManage: true };
  const canManage = permissions.includes('eventbrite:manage');
  const canView = canManage || permissions.includes('eventbrite:view');
  return { canView, canManage };
}

export function forbidden(): Response {
  return new Response('Forbidden', { status: 403 });
}
