import { MessagingAttributes } from '@event-driven-io/almanac';
import type { MessageSource } from '../consumers/messageSources/messageSource';

export const messageSourceAttributes = (
  messageSource: Pick<MessageSource, 'name' | 'partition'> | undefined,
) => ({
  ...(messageSource?.name !== undefined
    ? { [MessagingAttributes.destination.name]: messageSource.name }
    : {}),
  ...(messageSource?.partition !== undefined
    ? {
        [MessagingAttributes.destination.partition.id]: messageSource.partition,
      }
    : {}),
});
