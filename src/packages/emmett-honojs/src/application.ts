import {
  currentDefaultObservability,
  LogEvent,
  noopLogger,
  onShutdown,
  type Observability,
  type ProblemDocument,
} from '@event-driven-io/emmett';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { etag } from 'hono/etag';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { defaultErrorToProblemDetailsMapping } from './middlewares/problemDetailsMiddleware';
import { traceIdMiddleware } from './middlewares/traceIdMiddleware';

export type ErrorToProblemDetailsMapping = (
  error: Error,
) => ProblemDocument | undefined;

export type WebApiSetup = (router: Hono) => void;

export type ApplicationOptions = {
  apis: WebApiSetup[];
  mapError?: ErrorToProblemDetailsMapping;
  disableProblemDetailsMiddleware?: boolean;
  observability?: Partial<Observability<string>>;
  disableTraceIdHeader?: boolean;
};

export const registerWebApi = (
  application: Hono,
  apis: WebApiSetup[],
): Hono => {
  const router = new Hono();

  for (const api of apis) {
    api(router);
  }
  application.route('/', router);

  return application;
};

export const configureApplication = (
  application: Hono,
  options: ApplicationOptions,
): Hono => {
  const {
    apis,
    mapError,
    disableProblemDetailsMiddleware,
    observability,
    disableTraceIdHeader,
  } = options;

  application.use(etag());

  const isObservabilityRegistered =
    observability !== undefined || currentDefaultObservability() !== undefined;

  if (isObservabilityRegistered && disableTraceIdHeader !== true)
    application.use(traceIdMiddleware);

  registerWebApi(application, apis);

  // add problem details middleware
  if (!disableProblemDetailsMiddleware) {
    application.onError((error, c) => {
      // Replace with different mechanism as each app instance can only have defined one onError handler
      const problemDetails =
        mapError?.(error) ?? defaultErrorToProblemDetailsMapping(error);
      const response = c.json(
        problemDetails,
        problemDetails?.status as ContentfulStatusCode,
      );
      response.headers.set('Content-Type', 'application/problem+json');
      return response;
    });
  }

  return application;
};

export type StartApiOptions = {
  port?: number;
  observability?: Partial<Observability<string>>;
};

export const getApplication = (options: ApplicationOptions): Hono =>
  configureApplication(new Hono(), options);

/**
 * Starts an HTTP server for the application on `port`, 3000 by default. On
 * SIGTERM or SIGINT the server stops taking requests and finishes the ones in
 * progress, in the `entryPoints` shutdown step.
 *
 * @returns The started HTTP server.
 */
export const startAPI = (
  app: Hono,
  options: StartApiOptions = { port: 3000 },
) => {
  const { port } = options;
  const log =
    options.observability?.logger ??
    currentDefaultObservability()?.logger ??
    noopLogger;

  const server = serve(
    {
      fetch: app.fetch,
      port,
    },
    (info) =>
      log(
        LogEvent.info('emmett.server.listening', {
          body: 'Server listening',
          attributes: { 'server.port': info.port },
        }),
      ),
  );
  const stopClosingOnShutdown = onShutdown(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
    { stage: 'entryPoints' },
  );
  server.on('close', stopClosingOnShutdown);

  return server;
};
