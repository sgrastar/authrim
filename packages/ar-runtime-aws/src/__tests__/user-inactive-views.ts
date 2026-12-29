// What an administrator reads of a user who is no longer active, over the HTTP runtime of a fresh
// environment, for the SQLite and the PostgreSQL test of it: the user suspended or locked through
// the Admin API, then the user detail, the users list and the user's groups. Not a test file
// itself.
import { expect, it } from 'vitest';

export interface InactiveUserViewsContext {
  /** Sends a request as the signed-in administrator. */
  send(
    path: string,
    init?: { method?: string; body?: unknown }
  ): Promise<{ status: number; body: Record<string, unknown> }>;
  /** Creates an active user and answers its ID. */
  createUser(): Promise<string>;
}

export function testInactiveUserViews(context: () => InactiveUserViewsContext): void {
  async function answer(
    status: number,
    path: string,
    init?: { method?: string; body?: unknown }
  ): Promise<Record<string, unknown>> {
    const response = await context().send(path, init);
    expect(response.status, `${path}: ${JSON.stringify(response.body)}`).toBe(status);
    return response.body;
  }

  it.each([
    ['suspend', 'suspended'],
    ['lock', 'locked'],
  ] as const)(
    'still opens a user after %s, restricted, and refuses its groups as not active',
    async (action, status) => {
      const userId = await context().createUser();
      const path = `/api/admin/users/${userId}`;
      const { user } = await answer(200, path);
      const { email } = user as { email: string };
      expect(email).toContain('@');
      await answer(200, `${path}/groups`);

      await answer(200, `${path}/${action}`, {
        method: 'POST',
        body: { reason_code: 'security_incident' },
      });

      expect(await answer(200, path)).toMatchObject({
        user: { id: userId, email, status },
        passkeys: [],
        totp_credentials: [],
        customFields: [],
        restricted: true,
      });
      expect(
        await answer(200, `/api/admin/users?search=${encodeURIComponent(email)}`)
      ).toMatchObject({ users: [{ id: userId, email, status }] });
      expect(await answer(409, `${path}/groups`)).toMatchObject({ error: 'conflict' });
    }
  );
}
