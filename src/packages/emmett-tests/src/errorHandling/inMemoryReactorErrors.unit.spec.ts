import { getInMemoryEventStore, Scheduler } from '@event-driven-io/emmett';
import { describe } from 'vitest';
import {
  testReactorRecordsFailureAsEvent,
  testReactorSkipsAndStops,
  type ConsumerFactory,
  type ReactorConsumer,
} from './reactorErrors.features';

const inMemoryConsumerFactory: ConsumerFactory = () => {
  const eventStore = getInMemoryEventStore();

  const scheduler = Scheduler.fixed();
  const consumer: ReactorConsumer = eventStore.consumer({ scheduler });

  return Promise.resolve({ eventStore, consumer, scheduler });
};

void describe('In-memory consumer', () => {
  testReactorRecordsFailureAsEvent(inMemoryConsumerFactory);
  testReactorSkipsAndStops(inMemoryConsumerFactory);
});
