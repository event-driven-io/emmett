import { getInMemoryEventStore } from '@event-driven-io/emmett';
import { describe } from 'vitest';
import {
  testConsumerHandlesConcurrentWrites,
  type ConcurrencyConsumer,
  type ConsumerConcurrencyFactory,
} from './consumerConcurrency.features';

const inMemoryConsumerFactory: ConsumerConcurrencyFactory = () => {
  const eventStore = getInMemoryEventStore();

  return Promise.resolve({
    eventStore,
    consumer: (): ConcurrencyConsumer => eventStore.consumer(),
  });
};

void describe('In-memory consumer', () => {
  testConsumerHandlesConcurrentWrites(inMemoryConsumerFactory);
});
