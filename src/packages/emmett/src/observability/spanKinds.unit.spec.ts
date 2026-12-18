import { ObservabilitySpec } from '@event-driven-io/almanac';
import { v4 as uuid } from 'uuid';
import { describe, it } from 'vitest';
import { CommandHandler } from '../commandHandling';
import { getInMemoryEventStore } from '../eventStore';
import { projections } from '../projections';
import type { Event } from '../typing';
import { WorkflowHandler } from '../workflows/handleWorkflow';
import {
  workflowOptions,
  type InitiateGroupCheckout,
} from '../workflows/workflow.testHelpers';
import { EmmettAttributes, EmmettTelemetryNaming } from './attributes';
import { Scheduler } from '../utils';

type ItemAdded = Event<'ItemAdded', { productId: string }>;

describe('Emmett span kinds', () => {
  const given = ObservabilitySpec.for({ naming: EmmettTelemetryNaming });

  it('records every span that is not messaging as INTERNAL', () => {
    const cartId = uuid();
    const initiateGroupCheckout: InitiateGroupCheckout = {
      type: 'InitiateGroupCheckout',
      kind: 'Command',
      data: {
        groupCheckoutId: uuid(),
        clerkId: 'clerk-1',
        guestStayAccountIds: ['guest-1'],
        now: new Date('2026-01-01T00:00:00.000Z'),
      },
    };

    return given((observability) => ({
      eventStore: getInMemoryEventStore({
        projections: projections.inline([
          {
            name: 'cart_summary',
            canHandle: ['ItemAdded'],
            handle: () => {},
          },
        ]),
        observability,
      }),
      handleCommand: CommandHandler<{ count: number }, ItemAdded>({
        evolve: (state) => state,
        initialState: () => ({ count: 0 }),
        commandType: 'AddItem',
        observability,
      }),
      handleWorkflow: WorkflowHandler({ ...workflowOptions, observability }),
      observability,
    }))
      .when(
        async ({
          eventStore,
          handleCommand,
          handleWorkflow,
          observability,
        }) => {
          await handleCommand(eventStore, cartId, () => ({
            type: 'ItemAdded',
            data: { productId: 'p1' },
          }));
          await handleWorkflow(eventStore, initiateGroupCheckout);

          const scheduler = Scheduler.fixed();
          const consumer = eventStore.consumer({
            observability: { ...observability, pollTracing: 'verbose' },
            scheduler,
          });
          consumer.reactor<ItemAdded>({
            processorId: 'cart-reactor',
            canHandle: ['ItemAdded'],
            stopAfter: () => true,
            eachMessage: () => {},
            hooks: { onStart: () => Promise.resolve() },
            lock: {
              lock: {
                tryAcquire: () => Promise.resolve(true),
                release: () => Promise.resolve(),
              },
            },
          });
          await scheduler.advanceUntil(consumer.start());
          await consumer.close();
        },
      )
      .then(({ spans }) => {
        for (const name of [
          'emmett.command.handle AddItem',
          'emmett.command.decide AddItem',
          'emmett.workflow.handle InitiateGroupCheckout',
          'emmett.projection.handle cart_summary',
          'emmett.processor.hooks.on_start',
          'emmett.consumer.read',
          'emmett.consumer.deliver cart-reactor',
          'emmett.consumer.start',
          'emmett.consumer.stop',
          'emmett.consumer.close',
          'emmett.processor.start',
          'emmett.processor.stop',
          'emmett.processor.close',
          'emmett.processor.lock.acquire',
          'emmett.processor.lock.release',
          'emmett.processor.checkpoint.read',
        ])
          spans.hasSingleSpanNamed(name).hasKind('internal');

        for (const name of [
          'emmett.stream.aggregate',
          'emmett.stream.read',
          'emmett.stream.append',
        ])
          spans
            .hasSingleSpanNamed(name, {
              attributes: { [EmmettAttributes.stream.name]: cartId },
            })
            .hasKind('internal');
      });
  });
});
