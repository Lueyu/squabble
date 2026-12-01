/**
 * Application entry point.
 *
 * Bootstraps the NestJS (Express) application with Squabble's first-party
 * stack: the global auth guard (JWT), the direct Drizzle database connection,
 * JSON body limits, and the self-hosted static assets middleware for the
 * built SPA. All business REST APIs live under `/api`; the SPA shell is
 * rendered by the view controller from `dist/client`.
 */
import { NestFactory } from '@nestjs/core';
import { join } from 'path';
import { __express as hbsExpressEngine } from 'hbs';
import { Logger } from 'nestjs-pino';
import { ClsService } from 'nestjs-cls';

import type { NestExpressApplication } from '@nestjs/platform-express';
import type { RequestHandler } from 'express';
import { importBodyParsers } from './modules/import/screenshot-body-parser';
import { AppModule } from './app.module';
import { createLogger, registerTraceStore } from './common/platform/logging';
import { staticAssets } from './common/platform/static-assets.middleware';
import { isLocalWorkspaceMode, localWorkspaceRequestGuard, validateLocalWorkspaceConfig } from './modules/auth/local-workspace';

/**
 * Builds and starts the NestJS server.
 *
 * In development the process tolerates a dependency-resolution error instead
 * of aborting (`abortOnError`), which lets the dev server keep running; in
 * other environments it aborts on bootstrap errors as usual. Host/port are
 * read from `SERVER_HOST`/`SERVER_PORT` env vars with `0.0.0.0`/`3000`
 * defaults.
 */
async function bootstrap() {
  validateLocalWorkspaceConfig();
  const crashLogger = createLogger('process');
  // A rejected promise or an uncaught throw used to kill the process with only
  // Node's default handler, which writes an unstructured line the log pipeline
  // cannot index. Record the actual error first, then keep the default
  // behaviour: an unknown state after a throw is not safe to serve.
  process.on('unhandledRejection', (reason) => {
    crashLogger.fatal({ err: reason }, 'unhandled promise rejection');
    process.exitCode = 1;
  });
  process.on('uncaughtException', (error) => {
    crashLogger.fatal({ err: error }, 'uncaught exception');
    process.exit(1);
  });
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    abortOnError: process.env.NODE_ENV !== 'development',
    bodyParser: false,
    // Every framework line goes through the same pino sink as application
    // logs, so startup, request and shutdown records share one format.
    bufferLogs: true,
  });
  app.useLogger(app.get(Logger));
  // The logger mixin reads the trace id from this store, so register it before
  // any request is served.
  registerTraceStore(app.get(ClsService));
  app.enableShutdownHooks();
  if (process.env.TRUST_PROXY === 'true') app.set('trust proxy', 1);

  if (isLocalWorkspaceMode()) app.use(localWorkspaceRequestGuard());

  if (process.env.SQUABBLE_DESKTOP_ORIGIN) {
    // The desktop shell serves the SPA on a private loopback origin. Reject
    // DNS-rebound hosts and cross-origin browser requests before any routes.
    const { desktopRequestGuard } = await import('../desktop/loopback.cjs') as {
      desktopRequestGuard: (origin: string) => RequestHandler;
    };
    app.use(desktopRequestGuard(process.env.SQUABBLE_DESKTOP_ORIGIN));
  }

  // Screenshot and library uploads need space for an 8MiB file encoded as base64.
  // Other bodies remain limited to 1MB. Keep every parser on the same version.
  app.use(...importBodyParsers());

  // Serve the built SPA bundle (hashed assets, favicon, logo) from dist/client.
  app.use(staticAssets(join(process.cwd(), 'dist/client')));

  const logger = createLogger('bootstrap');
  const host = process.env.SERVER_HOST || '0.0.0.0';
  const port = Number(process.env.SERVER_PORT || '3000');

  // Register the view engine so the built client HTML pages in dist/client
  // can be rendered. The template contains no placeholders today, but the
  // hbs pipeline keeps the door open for server-injected locals.
  app.setBaseViewsDir(join(process.cwd(), 'dist/client'));
  app.setViewEngine('html');
  app.engine('html', hbsExpressEngine);

  await app.listen(port, host);
  logger.info({ host, port }, 'Squabble server listening');
  logger.info({ baseUrl: `http://${host}:${port}/api` }, 'API endpoints ready');
}

bootstrap();
