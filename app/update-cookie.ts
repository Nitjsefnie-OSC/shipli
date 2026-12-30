import { cookies } from 'next/headers';

const COOKIE = 'shipli_update_hidden';

/** Die Version, deren Hinweis in diesem Browser ausgeblendet ist. */
export const hiddenUpdate = async () => (await cookies()).get(COOKIE)?.value;

export async function hideUpdate(tag: string) {
  (await cookies()).set(COOKIE, tag, { path: '/', maxAge: 365 * 24 * 3600, sameSite: 'lax', httpOnly: true });
}
