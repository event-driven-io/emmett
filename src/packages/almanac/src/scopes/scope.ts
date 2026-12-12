import type { TelemetryAttributes } from '../attributes';
import { scopeAttributes, type AttributeTarget } from '../attributes';
import { alwaysSample, type Sampler } from '../configuration';
import type { LogEvent } from '../loggers';
import { noopMeter, type Meter } from '../meters';
import type {
  ActiveSpan,
  Logger,
  ObservabilityContextGenerator,
  SpanContext,
  SpanLink,
  SpanStatus,
  TracePropagation,
  Tracer,
} from '../tracers';
import {
  defaultObservabilityContextGenerator,
  isNoopTracer,
  noopSpan,
  noopTracer,
  rootContext,
} from '../tracers';
import { logEventForSpan } from '../tracers/spanLogEvent';
import type {
  SpanDefinition,
  SpanDefinitionWithoutTarget,
  SpanDefinitionWithTarget,
} from './spanDefinition';

export type SetAttributesOptions = {
  target?: AttributeTarget;
};

/**
 * The message-flow half of {@link ObservabilityContext}, used to *seed* a
 * scope: `correlationId` groups a whole flow, `causationId` names the direct
 * cause. Trace and span aren't seedable here, they come from the scope's span
 * (or its `parent`).
 */
export type MessageContext = Partial<
  Pick<ObservabilityContext, 'correlationId' | 'causationId'>
>;

/**
 * The full observability context a scope carries: trace/span identify the
 * operation, correlation/causation trace the message flow. All four are the
 * same kind of data, read through one accessor: trace/span come from the
 * scope's span, correlation/causation from the context it carries; anything
 * absent is filled by the generator, and an unseeded causation roots itself on
 * the correlation.
 */
export type ObservabilityContext = {
  traceId: string;
  spanId: string;
  correlationId: string;
  causationId: string;
};

export type ScopeOptions = {
  meter?: Meter;
  attributePrefix?: string;
  attributes?: TelemetryAttributes;
  links?: SpanLink[];
  parent?: SpanContext;
  propagation?: TracePropagation;
  context?: MessageContext;
};

export type SpanTargetOptions = {
  target: string | undefined;
};

export type ObservabilityScope = {
  readonly meter: Meter;
  setAttributes(
    attrs: TelemetryAttributes,
    options?: SetAttributesOptions,
  ): void;
  setStatus(status: SpanStatus, options?: SetAttributesOptions): void;
  scope<T>(
    span: SpanDefinitionWithTarget,
    fn: (child: ObservabilityScope) => Promise<T>,
    options: ScopeOptions & SpanTargetOptions,
  ): Promise<T>;
  scope<T>(
    span: SpanDefinitionWithoutTarget,
    fn: (child: ObservabilityScope) => Promise<T>,
    options?: ScopeOptions,
  ): Promise<T>;
  log: Logger;
  addLink(link: SpanLink): void;
  /** The resolved observability context this scope carries (inherited by children). */
  context: ObservabilityContext;
};

export type StartScopeOptions<Result = unknown> =
  | (Omit<ScopeOptions, 'meter'> & {
      scope?: never;
      recordIf?: (result: Result) => boolean;
    })
  | (Omit<ScopeOptions, 'meter' | 'parent'> & {
      scope: ObservabilityScope;
      parent?: never;
      recordIf?: never;
    });

export type StartScope = {
  <T>(
    span: SpanDefinitionWithTarget,
    fn: (scope: ObservabilityScope) => Promise<T>,
    options: StartScopeOptions<T> & SpanTargetOptions,
  ): Promise<T>;
  <T>(
    span: SpanDefinitionWithoutTarget,
    fn: (scope: ObservabilityScope) => Promise<T>,
    options?: StartScopeOptions<T>,
  ): Promise<T>;
};

export type ScopeObservability = {
  meter?: Meter;
  tracer: Tracer;
  logger?: Logger;
  sampler?: Sampler;
  attributeTarget?: AttributeTarget;
  attributePrefix?: string;
  propagation?: TracePropagation;
  contextGenerator?: ObservabilityContextGenerator;
};

type AnyScopeOptions = ScopeOptions & Partial<SpanTargetOptions>;

type AnyStartScopeOptions<T> = StartScopeOptions<T> &
  Partial<SpanTargetOptions>;

const spanName = (span: SpanDefinition, target: string | undefined): string =>
  target ? `${span.operation} ${target}` : span.operation;

const connectTrace = (
  parent: SpanContext | undefined,
  links: SpanLink[] | undefined,
  propagation: TracePropagation | undefined,
) => {
  if (parent === rootContext)
    return { parent: undefined, links, propagation: 'links' as const };

  return parent && propagation === 'links'
    ? { parent: undefined, links: [...(links ?? []), parent], propagation }
    : { parent, links, propagation };
};

const hasSpanContext = (context: SpanContext): boolean =>
  context.traceId !== '' && context.spanId !== '';

const logForScope = (
  span: ActiveSpan,
  logger: Logger | undefined,
  messageContext: MessageContext,
  attributePrefix: string,
  scopeEvent: LogEvent,
): void => {
  const event: LogEvent = {
    ...scopeEvent,
    metadata: {
      ...scopeEvent.metadata,
      attributePrefix: scopeEvent.metadata.attributePrefix ?? attributePrefix,
      correlationId:
        scopeEvent.metadata.correlationId ?? messageContext.correlationId,
      causationId:
        scopeEvent.metadata.causationId ?? messageContext.causationId,
    },
  };

  if (logger === undefined) {
    span.log(event);
    return;
  }

  const context = span.spanContext();
  logger(hasSpanContext(context) ? logEventForSpan(event, context) : event);
};

const makeScope = (
  span: ActiveSpan,
  root: ActiveSpan,
  observability: ScopeObservability,
  inherited: Partial<ObservabilityContext> = {},
): ObservabilityScope => {
  const generator =
    observability.contextGenerator ?? defaultObservabilityContextGenerator;
  const attributePrefix = observability.attributePrefix ?? 'almanac';
  let context: ObservabilityContext | undefined;
  const getContext = (): ObservabilityContext => {
    if (context) return context;
    const spanContext = span.spanContext();
    const correlationId =
      inherited.correlationId ?? generator.generateCorrelationId();
    // The four ids resolve the same way: trace/span come from this scope's span
    // (a child always mints its own), correlation/causation from the inherited
    // context; anything absent is generated once and inherited by children.
    context = {
      traceId:
        spanContext.traceId || inherited.traceId || generator.generateTraceId(),
      spanId: spanContext.spanId || generator.generateSpanId(),
      correlationId,
      causationId: inherited.causationId ?? correlationId,
    };
    return context;
  };

  return {
    meter: observability.meter ?? noopMeter(),
    setAttributes: (attrs, opts?) => {
      if (span === root) {
        root.setAttributes(attrs);
        return;
      }
      const target = opts?.target ?? observability.attributeTarget ?? 'both';
      if (target !== 'currentSpan') root.setAttributes(attrs);
      if (target !== 'mainSpan') span.setAttributes(attrs);
    },
    setStatus: (status, opts?) => {
      if (span === root) {
        root.setStatus(status);
        return;
      }
      const target = opts?.target ?? observability.attributeTarget ?? 'both';
      if (target !== 'currentSpan') root.setStatus(status);
      if (target !== 'mainSpan') span.setStatus(status);
    },
    scope: <T>(
      childSpan: SpanDefinition,
      childFn: (child: ObservabilityScope) => Promise<T>,
      childOpts?: AnyScopeOptions,
    ): Promise<T> => {
      const currentContext = span.spanContext();
      const propagation = childOpts?.propagation ?? observability.propagation;
      const connection =
        childOpts?.parent !== undefined
          ? connectTrace(childOpts.parent, childOpts.links, propagation)
          : {
              parent: hasSpanContext(currentContext)
                ? currentContext
                : undefined,
              links: childOpts?.links,
              propagation,
            };
      const childContext: Partial<ObservabilityContext> = {
        ...getContext(),
        ...childOpts?.context,
      };
      const childPrefix = childOpts?.attributePrefix ?? attributePrefix;

      return observability.tracer.startSpan(
        spanName(childSpan, childOpts?.target),
        async (activeChildSpan) => {
          const child = makeScope(
            activeChildSpan,
            root,
            {
              ...observability,
              meter: childOpts?.meter ?? observability.meter,
              attributePrefix: childPrefix,
            },
            childContext,
          );
          if (activeChildSpan !== noopSpan)
            activeChildSpan.setAttributes(
              messageContextAttributes(childPrefix, child.context),
            );
          return childFn(child);
        },
        {
          kind: childSpan.kind,
          attributePrefix: childPrefix,
          attributes: childOpts?.attributes,
          ...connection,
        },
      );
    },
    log: (event) =>
      logForScope(
        span,
        observability.logger,
        getContext(),
        attributePrefix,
        event,
      ),
    addLink: (link) => span.addLink(link),
    get context() {
      return getContext();
    },
  };
};

const messageContextAttributes = (
  attributePrefix: string,
  context: ObservabilityContext,
): TelemetryAttributes => {
  const attrs = scopeAttributes(attributePrefix).message;
  return {
    [attrs.correlationId]: context.correlationId,
    [attrs.causationId]: context.causationId,
  };
};

const makeNoTraceScope = (
  observability: ScopeObservability,
  context: MessageContext = {},
): ObservabilityScope =>
  makeScope(
    noopSpan,
    noopSpan,
    {
      ...observability,
      logger: observability.logger ?? observability.tracer.log,
      tracer: noopTracer(),
    },
    context,
  );

export const noopScope: ObservabilityScope = makeNoTraceScope({
  tracer: noopTracer(),
  contextGenerator: defaultObservabilityContextGenerator,
});

export const ObservabilityScope = (
  observability: ScopeObservability,
  factoryOptions?: { defaultAttributes?: TelemetryAttributes },
) => {
  const sampler = observability.sampler ?? alwaysSample;
  const defaultAttrs = factoryOptions?.defaultAttributes ?? {};

  const rootScope = (
    rootSpan: ActiveSpan,
    attributePrefix: string,
    context: MessageContext | undefined,
    meter = observability.meter,
  ): ObservabilityScope => {
    const scope = makeScope(
      rootSpan,
      rootSpan,
      { ...observability, meter, attributePrefix },
      context,
    );
    if (rootSpan !== noopSpan) {
      rootSpan.setAttributes({
        [scopeAttributes(attributePrefix).main]: true,
        ...messageContextAttributes(attributePrefix, scope.context),
      });
    }
    return scope;
  };

  const startRecordedIf = async <T>(
    span: SpanDefinition,
    fn: (scope: ObservabilityScope) => Promise<T>,
    recordIf: (result: T) => boolean,
    options: AnyStartScopeOptions<T>,
    attributePrefix: string,
    attributes: TelemetryAttributes,
  ): Promise<T> => {
    if (isNoopTracer(observability.tracer))
      return fn(
        makeNoTraceScope(
          { ...observability, attributePrefix },
          options.context,
        ),
      );

    const startTime = observability.tracer.now();
    const unrecorded = makeScope(
      noopSpan,
      noopSpan,
      {
        ...observability,
        attributePrefix,
        logger: observability.logger ?? observability.tracer.log,
      },
      options.context,
    );
    const calls: ((scope: ObservabilityScope) => void)[] = [];
    const collectedLinks: SpanLink[] = [];
    const pending: ObservabilityScope = {
      meter: unrecorded.meter,
      setAttributes: (attrs, opts?) =>
        calls.push((scope) => scope.setAttributes(attrs, opts)),
      setStatus: (status, opts?) =>
        calls.push((scope) => scope.setStatus(status, opts)),
      log: (event) => unrecorded.log(event),
      addLink: (link) => collectedLinks.push(link),
      scope: <C>(
        childSpan: SpanDefinition,
        childFn: (child: ObservabilityScope) => Promise<C>,
        childOpts?: AnyScopeOptions,
      ): Promise<C> => {
        const childPrefix = childOpts?.attributePrefix ?? attributePrefix;
        const childAttributes = childOpts?.attributes ?? {};
        const childContext: MessageContext = {
          correlationId: unrecorded.context.correlationId,
          causationId: unrecorded.context.causationId,
          ...childOpts?.context,
        };
        return observability.tracer.startSpan(
          spanName(childSpan, childOpts?.target),
          (rootSpan) =>
            childFn(
              rootScope(rootSpan, childPrefix, childContext, childOpts?.meter),
            ),
          {
            kind: childSpan.kind,
            attributePrefix: childPrefix,
            attributes: childAttributes,
            ...connectTrace(
              childOpts?.parent ?? rootContext,
              childOpts?.links,
              childOpts?.propagation ?? observability.propagation,
            ),
          },
        );
      },
      get context() {
        return unrecorded.context;
      },
    };

    let outcome: { ok: true; result: T } | { ok: false; error: unknown };
    try {
      outcome = { ok: true, result: await fn(pending) };
    } catch (error) {
      outcome = { ok: false, error };
    }

    if (outcome.ok && !recordIf(outcome.result)) return outcome.result;

    const mergedLinks = [...(options.links ?? []), ...collectedLinks];

    return observability.tracer.startSpan(
      spanName(span, options.target),
      (rootSpan) => {
        const scope = rootScope(rootSpan, attributePrefix, {
          correlationId: unrecorded.context.correlationId,
          causationId: unrecorded.context.causationId,
        });
        calls.forEach((call) => call(scope));
        return Promise.resolve().then(() => {
          if (outcome.ok) return outcome.result;
          throw outcome.error;
        });
      },
      {
        kind: span.kind,
        attributePrefix,
        attributes,
        ...connectTrace(
          options.parent,
          mergedLinks.length > 0 ? mergedLinks : undefined,
          options.propagation ?? observability.propagation,
        ),
        startTime,
      },
    );
  };

  const startScope: StartScope = <T>(
    span: SpanDefinition,
    fn: (scope: ObservabilityScope) => Promise<T>,
    options?: AnyStartScopeOptions<T>,
  ): Promise<T> => {
    const mergedAttrs = { ...defaultAttrs, ...(options?.attributes ?? {}) };
    if (options?.scope) {
      const { scope, ...childOptions } = options;
      const delegated = {
        attributePrefix: observability.attributePrefix,
        ...childOptions,
        attributes: mergedAttrs,
        meter: observability.meter,
      };
      return span.requiresTarget
        ? scope.scope(span, fn, { ...delegated, target: options.target })
        : scope.scope(span, fn, delegated);
    }

    const attributePrefix =
      options?.attributePrefix ?? observability.attributePrefix ?? 'almanac';

    if (!sampler.shouldSample(span.operation, mergedAttrs)) {
      return fn(
        makeNoTraceScope(
          { ...observability, attributePrefix },
          options?.context,
        ),
      );
    }

    if (options?.recordIf)
      return startRecordedIf(
        span,
        fn,
        options.recordIf,
        options,
        attributePrefix,
        mergedAttrs,
      );

    return observability.tracer.startSpan(
      spanName(span, options?.target),
      (rootSpan) => fn(rootScope(rootSpan, attributePrefix, options?.context)),
      {
        kind: span.kind,
        attributePrefix,
        attributes: mergedAttrs,
        ...connectTrace(
          options?.parent,
          options?.links,
          options?.propagation ?? observability.propagation,
        ),
      },
    );
  };

  return { startScope };
};
