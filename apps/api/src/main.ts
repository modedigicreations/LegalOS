import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import helmet from 'helmet';
import { createPgPool, runMigrations } from '@legalos/db';
import { AppModule } from './app.module.js';

export async function createLegalOsApp(): Promise<NestExpressApplication> {
  if (process.env.DATABASE_ADMIN_URL) {
    const adminPool = createPgPool(process.env.DATABASE_ADMIN_URL);
    try {
      await runMigrations(adminPool);
    } finally {
      await adminPool.end();
    }
  }

  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: ['error', 'warn', 'log'],
    // Keeps the exact request bytes so the Paystack webhook signature can be checked.
    rawBody: true,
  });

  // Behind the web app's server-side proxy every request arrives from the web
  // server. Set TRUST_PROXY (e.g. "loopback" or a subnet) so the client IP the
  // proxy forwards in X-Forwarded-For is used for per-IP rate limits.
  if (process.env.TRUST_PROXY) {
    app.set('trust proxy', process.env.TRUST_PROXY);
  }

  app.useBodyParser('json', { limit: '30mb' });
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'none'"],
          frameAncestors: ["'none'"],
        },
      },
      referrerPolicy: { policy: 'no-referrer' },
    }),
  );

  const allowedOrigins = (
    process.env.CORS_ORIGINS ?? 'http://localhost:3200,http://127.0.0.1:3200'
  )
    .split(',')
    .map((s) => s.trim());

  app.enableCors({
    origin: allowedOrigins,
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-Step-Up-Token',
    ],
  });

  return app;
}

const isDirectRun =
  process.argv[1] &&
  (process.argv[1].endsWith('/main.js') || process.argv[1].endsWith('\\main.js'));

if (isDirectRun) {
  const port = Number(process.env.PORT ?? 4200);
  createLegalOsApp()
    .then(async (app) => {
      // Railway stops the old container with SIGTERM on every deploy. Close
      // cleanly and exit 0 so a routine redeploy is not reported as a crash.
      let stopping = false;
      const stop = (signal: string) => {
        if (stopping) return;
        stopping = true;
        console.log(`LegalOS API received ${signal}; shutting down.`);
        const force = setTimeout(() => process.exit(0), 10_000);
        force.unref();
        app
          .close()
          .catch((err: unknown) => console.error('Error during shutdown:', err))
          .finally(() => process.exit(0));
      };
      process.on('SIGTERM', () => stop('SIGTERM'));
      process.on('SIGINT', () => stop('SIGINT'));
      await app.listen(port);
    })
    .then(() => {
      console.log(`LegalOS High-Assurance API listening on port ${port}`);
    })
    .catch((err) => {
      console.error('Failed to start LegalOS API:', err);
      process.exit(1);
    });
}
