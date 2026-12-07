import type { MetadataRoute } from 'next';
import { publicUrl } from '@/lib/server/site';

export default function robots(): MetadataRoute.Robots {
  const site = publicUrl();
  return {
    rules: {
      userAgent: '*',
      allow: ['/', '/login', '/register', '/privacy', '/terms'],
      disallow: ['/api/', '/workspace', '/portal', '/platform', '/reset-password'],
    },
    ...(site ? { sitemap: new URL('/sitemap.xml', site).toString(), host: site.origin } : {}),
  };
}
