import type { MetadataRoute } from 'next';
import { publicUrl } from '@/lib/server/site';

export default function sitemap(): MetadataRoute.Sitemap {
  const site = publicUrl();
  if (!site) return [];
  return [
    { url: new URL('/', site).toString(), changeFrequency: 'monthly', priority: 1 },
    { url: new URL('/register', site).toString(), changeFrequency: 'yearly', priority: 0.6 },
    { url: new URL('/login', site).toString(), changeFrequency: 'yearly', priority: 0.4 },
    { url: new URL('/privacy', site).toString(), changeFrequency: 'yearly', priority: 0.3 },
    { url: new URL('/terms', site).toString(), changeFrequency: 'yearly', priority: 0.3 },
  ];
}
