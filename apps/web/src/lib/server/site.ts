/**
 * The public address of the web app, e.g. https://legalos.example.ng.
 * When set, other hostnames (such as the platform's default domain) redirect
 * to it, and it is used for canonical links, robots.txt and the sitemap.
 */
export function publicUrl(): URL | null {
  const raw = process.env.LEGALOS_PUBLIC_URL?.trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' || url.protocol === 'http:' ? new URL(url.origin) : null;
  } catch {
    return null;
  }
}
