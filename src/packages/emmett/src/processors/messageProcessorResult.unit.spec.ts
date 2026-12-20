import { describe, it } from 'vitest';
import { EmmettError } from '../errors';
import { assertEqual } from '../testing';
import { MessageProcessor } from './types';

void describe('MessageProcessor.result', () => {
  const failure = new EmmettError('boom');

  void describe('isError', () => {
    void it('returns true for a stop that carries an error', () => {
      assertEqual(
        true,
        MessageProcessor.result.isError(
          MessageProcessor.result.stop({ error: failure }),
        ),
      );
    });

    void it('returns false for a stop without an error', () => {
      assertEqual(
        false,
        MessageProcessor.result.isError(
          MessageProcessor.result.stop({ reason: 'Stop condition reached' }),
        ),
      );
    });

    void it('returns false for an acknowledgement, a skip, or no result', () => {
      assertEqual(false, MessageProcessor.result.isError({ type: 'ACK' }));
      assertEqual(
        false,
        MessageProcessor.result.isError(MessageProcessor.result.skip()),
      );
      assertEqual(false, MessageProcessor.result.isError(undefined));
    });
  });

  void describe('isConflict', () => {
    void it('returns true for TAKEN_OVER and MISMATCH stop results', () => {
      assertEqual(
        true,
        MessageProcessor.result.isConflict(
          MessageProcessor.result.stop({ reason: 'TAKEN_OVER' }),
        ),
      );
      assertEqual(
        true,
        MessageProcessor.result.isConflict(
          MessageProcessor.result.stop({ reason: 'MISMATCH' }),
        ),
      );
    });

    void it('returns false for non-conflict stops and other results', () => {
      assertEqual(
        false,
        MessageProcessor.result.isConflict(
          MessageProcessor.result.stop({ reason: 'Stop condition reached' }),
        ),
      );
      assertEqual(
        false,
        MessageProcessor.result.isConflict(
          MessageProcessor.result.stop({ error: failure }),
        ),
      );
      assertEqual(false, MessageProcessor.result.isConflict({ type: 'ACK' }));
      assertEqual(false, MessageProcessor.result.isConflict(undefined));
    });
  });

  void describe('isSuccess', () => {
    void it('returns true for acknowledgement, skip, clean stop, and no result', () => {
      assertEqual(true, MessageProcessor.result.isSuccess(undefined));
      assertEqual(true, MessageProcessor.result.isSuccess({ type: 'ACK' }));
      assertEqual(
        true,
        MessageProcessor.result.isSuccess(MessageProcessor.result.skip()),
      );
      assertEqual(
        true,
        MessageProcessor.result.isSuccess(
          MessageProcessor.result.stop({ reason: 'Stop condition reached' }),
        ),
      );
    });

    void it('returns false for error and conflict stop results', () => {
      assertEqual(
        false,
        MessageProcessor.result.isSuccess(
          MessageProcessor.result.stop({ error: failure }),
        ),
      );
      assertEqual(
        false,
        MessageProcessor.result.isSuccess(
          MessageProcessor.result.stop({ reason: 'TAKEN_OVER' }),
        ),
      );
      assertEqual(
        false,
        MessageProcessor.result.isSuccess(
          MessageProcessor.result.stop({ reason: 'MISMATCH' }),
        ),
      );
    });
  });
});
