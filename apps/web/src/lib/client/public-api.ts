import { describeError } from '@/lib/client/session';

/** POSTs to a public (no sign-in) API endpoint through the same-origin proxy. */
export async function postPublic<T = Record<string, unknown>>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`/api/backend/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    credentials: 'omit',
  });
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (res.status === 429) throw new Error('Too many attempts. Please wait a few minutes and try again.');
  if (!res.ok) throw new Error(describeError(data, 'Something went wrong. Please try again.'));
  return data as T;
}
