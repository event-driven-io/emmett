import Compress from '@fastify/compress';
import Etag from '@fastify/etag';
import Form from '@fastify/formbody';
import {
  currentDefaultObservability,
  onShutdown,
  type Observability,
} from '@event-driven-io/emmett';
import Fastify, {
  type FastifyInstance,
  type FastifyPluginAsync,
  type FastifyPluginCallback,
  type FastifyPluginOptions,
  type FastifyServerOptions,
} from 'fastify';
import {
  problemDetailsErrorHandler,
  type ErrorToProblemDetailsMapping,
} from './problemDetailsErrorHandler';
import { traceIdHook } from './traceIdHook';

export * from './problemDetailsErrorHandler';
export * from './traceIdHook';

// TODO: THIS WILL NEED TO BE BETTER TYPED
type Plugin = {
  plugin: FastifyPluginAsync | FastifyPluginCallback;
  options: FastifyPluginOptions;
};

const defaultPlugins: Plugin[] = [
  { plugin: Etag, options: {} },
  { plugin: Compress, options: { global: false } },
  { plugin: Form, options: {} },
];

export interface ApplicationOptions {
  serverOptions?: FastifyServerOptions;
  registerRoutes?: (app: FastifyInstance) => void;
  activeDefaultPlugins?: Plugin[];
  observability?: Partial<Observability<string>>;
  disableTraceIdHeader?: boolean;
  mapError?: ErrorToProblemDetailsMapping;
}

/**
 * Creates a Fastify application with the default plugins, the routes that
 * `registerRoutes` adds and, when observability is set up, the trace id
 * header. On SIGTERM or SIGINT the application closes in the `entryPoints`
 * shutdown step.
 *
 * @returns The application, not listening yet; start it with {@link startAPI}.
 */
export const getApplication = async (options: ApplicationOptions) => {
  const {
    registerRoutes,
    activeDefaultPlugins = defaultPlugins,
    serverOptions,
    observability,
    disableTraceIdHeader,
    mapError,
  } = options;

  const app: FastifyInstance = Fastify(serverOptions);

  const isObservabilityRegistered =
    observability !== undefined || currentDefaultObservability() !== undefined;

  if (isObservabilityRegistered && disableTraceIdHeader !== true)
    app.addHook('onRequest', traceIdHook);

  await Promise.all(
    activeDefaultPlugins.map(async ({ plugin, options }) => {
      await app.register(plugin, options);
    }),
  );

  if (mapError) app.setErrorHandler(problemDetailsErrorHandler(mapError));

  if (registerRoutes) {
    registerRoutes(app);
  }

  const stopClosingOnShutdown = onShutdown(() => app.close(), {
    stage: 'entryPoints',
  });

  app.addHook('onClose', (instance, done) => {
    stopClosingOnShutdown();
    done();
  });

  return app;
};

export type StartApiOptions = {
  port?: number;
};

export const startAPI = async (
  app: FastifyInstance,
  options: StartApiOptions = { port: 5000 },
) => {
  const { port } = options;
  try {
    await app.listen({ port });
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
};
