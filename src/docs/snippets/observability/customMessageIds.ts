import {
  defaultObservabilityContextGenerator,
  type ObservabilityContextGenerator,
} from '@event-driven-io/almanac';
import { getInMemoryEventStore } from '@event-driven-io/emmett';
import { v7 as uuidv7 } from 'uuid';

const contextGenerator: ObservabilityContextGenerator = {
  ...defaultObservabilityContextGenerator,
  generateMessageId: (context) => {
    const entity = context?.streamName.split('-')[0] ?? 'message';
    return `${entity}-${uuidv7()}`;
  },
};

const eventStore = getInMemoryEventStore({
  observability: { contextGenerator },
});

await eventStore.appendToStream('order-123', [
  { type: 'OrderPlaced', data: { orderId: '123' } },
]);
