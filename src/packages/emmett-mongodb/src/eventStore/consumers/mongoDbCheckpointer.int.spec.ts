import { assertDeepEqual } from '@event-driven-io/emmett';
import { MongoClient } from 'mongodb';
import { afterAll, beforeAll, describe, it } from 'vitest';
import {
  sharedMongoDBDatabase,
  type SharedMongoDBDatabase,
} from '../../testing/sharedMongoDBDatabase';
import { toMongoDBCheckpoint, type MongoDBCheckpoint } from './messageSource';
import {
  mongoDBCheckpointer,
  readProcessorCheckpoint,
  storeProcessorCheckpoint,
} from './mongoDBCheckpointer';
import type { MongoDBProcessorHandlerContext } from './mongoDBProcessor';

void describe('storeProcessorCheckpoint and readProcessorCheckpoint tests', () => {
  let database: SharedMongoDBDatabase;
  let client: MongoClient;

  const processorId = 'processorId-1';
  const resumeToken1: MongoDBCheckpoint = toMongoDBCheckpoint(
    {
      _data:
        '82687E948D000000032B042C0100296E5A100461BBC0449CFA4531AE298EB6083F923A463C6F7065726174696F6E54797065003C696E736572740046646F63756D656E744B65790046645F69640064687E948DC5FE3CA1AF560962000004',
    },
    undefined,
  );
  const resumeToken2: MongoDBCheckpoint = toMongoDBCheckpoint(
    {
      _data:
        '82687E949E000000012B042C0100296E5A100461BBC0449CFA4531AE298EB6083F923A463C6F7065726174696F6E54797065003C7570646174650046646F63756D656E744B65790046645F69640064687E948DC5FE3CA1AF560962000004',
    },
    1,
  );
  const resumeToken3: MongoDBCheckpoint = toMongoDBCheckpoint(
    {
      _data:
        '82687E94D4000000012B042C0100296E5A100461BBC0449CFA4531AE298EB6083F923A463C6F7065726174696F6E54797065003C7570646174650046646F63756D656E744B65790046645F69640064687E948DC5FE3CA1AF560962000004',
    },
    2,
  );
  beforeAll(async () => {
    database = sharedMongoDBDatabase();
    client = new MongoClient(database.connectionString, {
      directConnection: true,
    });

    await client.connect();
  });

  afterAll(async () => {
    await client.close();
    await database.close();
  });

  void it('should store successfully last proceeded MongoDB resume token for the first time', async () => {
    const result = await storeProcessorCheckpoint(client, {
      processorId,
      lastStoredCheckpoint: null,
      newCheckpoint: resumeToken1,
      version: 1,
    });

    assertDeepEqual(
      {
        success: true,
        newCheckpoint: resumeToken1,
      },
      result,
    );
  });

  void it('should store successfully a new checkpoint expecting the previous token', async () => {
    const result = await storeProcessorCheckpoint(client, {
      processorId,
      lastStoredCheckpoint: resumeToken1,
      newCheckpoint: resumeToken2,
      version: 2,
    });

    assertDeepEqual(
      {
        success: true,
        newCheckpoint: resumeToken2,
      },
      result,
    );
  });

  void it('it returns IGNORED when the newCheckpoint is the same or earlier than the lastProcessedPosition', async () => {
    const result = await storeProcessorCheckpoint(client, {
      processorId,
      lastStoredCheckpoint: resumeToken2,
      newCheckpoint: resumeToken1,
      version: 3,
    });

    assertDeepEqual(
      {
        success: false,
        reason: 'IGNORED',
      },
      result,
    );
  });

  void it('it returns MISMATCH when the lastProcessedPosition is not the one that is currently stored', async () => {
    const result = await storeProcessorCheckpoint(client, {
      processorId,
      lastStoredCheckpoint: resumeToken1,
      newCheckpoint: resumeToken3,
      version: 3,
    });

    assertDeepEqual(
      {
        success: false,
        reason: 'MISMATCH',
      },
      result,
    );
  });

  void it('it can save a checkpoint with a specific partition', async () => {
    const result = await storeProcessorCheckpoint(client, {
      processorId,
      lastStoredCheckpoint: null,
      newCheckpoint: resumeToken1,
      partition: 'partition-2',
      version: 1,
    });

    assertDeepEqual(
      {
        success: true,
        newCheckpoint: resumeToken1,
      },
      result,
    );
  });

  void it('it can read a position of a processor with the default partition', async () => {
    const result = await readProcessorCheckpoint(client, {
      processorId,
    });

    assertDeepEqual({ lastCheckpoint: resumeToken2 }, result);
  });

  void it('it can read a position of a processor with a defined partition', async () => {
    const result = await readProcessorCheckpoint(client, {
      processorId,
      partition: 'partition-2',
    });

    assertDeepEqual({ lastCheckpoint: resumeToken1 }, result);
  });

  void describe('mongoDBCheckpointer.reset', () => {
    const context = () =>
      ({
        session: { client },
        storage: { type: 'INLINE_COLLECTIONS' },
      }) as unknown as MongoDBProcessorHandlerContext;

    void it('resets a stored checkpoint to an explicit earlier position', async () => {
      const checkpointer = mongoDBCheckpointer();
      const resetProcessorId = 'processor-reset-mongodb-explicit';

      await storeProcessorCheckpoint(client, {
        processorId: resetProcessorId,
        lastStoredCheckpoint: null,
        newCheckpoint: resumeToken3,
        version: 1,
      });

      const resetResult = await checkpointer.reset(
        { processorId: resetProcessorId, toPosition: resumeToken1 },
        context(),
      );
      const afterReset = await checkpointer.read(
        { processorId: resetProcessorId },
        context(),
      );

      assertDeepEqual(
        {
          success: true,
          newCheckpoint: resumeToken1,
        },
        resetResult,
      );
      assertDeepEqual({ lastCheckpoint: resumeToken1 }, afterReset);
    });

    void it.each([
      { label: 'omitted', toPosition: undefined },
      { label: 'BEGINNING', toPosition: 'BEGINNING' as const },
    ])(
      'resets a stored checkpoint to BEGINNING when toPosition is $label',
      async ({ label, toPosition }) => {
        const checkpointer = mongoDBCheckpointer();
        const resetProcessorId = `processor-reset-mongodb-beginning-${label}`;

        await storeProcessorCheckpoint(client, {
          processorId: resetProcessorId,
          lastStoredCheckpoint: null,
          newCheckpoint: resumeToken3,
          version: 1,
        });

        const resetResult = await checkpointer.reset(
          { processorId: resetProcessorId, toPosition },
          context(),
        );
        const afterReset = await checkpointer.read(
          { processorId: resetProcessorId },
          context(),
        );

        assertDeepEqual({ success: true, newCheckpoint: null }, resetResult);
        assertDeepEqual({ lastCheckpoint: null }, afterReset);
      },
    );

    void it('handles reset to BEGINNING idempotently when no checkpoint exists yet', async () => {
      const checkpointer = mongoDBCheckpointer();
      const processorId = 'processor-reset-unknown-beginning';

      const resetResult = await checkpointer.reset({ processorId }, context());
      const afterReset = await checkpointer.read({ processorId }, context());

      assertDeepEqual({ success: true, newCheckpoint: null }, resetResult);
      assertDeepEqual({ lastCheckpoint: null }, afterReset);
    });

    void it('sets an explicit position when no checkpoint exists yet', async () => {
      const checkpointer = mongoDBCheckpointer();
      const processorId = 'processor-reset-unknown-explicit';

      const resetResult = await checkpointer.reset(
        { processorId, toPosition: resumeToken1 },
        context(),
      );
      const afterReset = await checkpointer.read({ processorId }, context());

      assertDeepEqual(
        {
          success: true,
          newCheckpoint: resumeToken1,
        },
        resetResult,
      );
      assertDeepEqual({ lastCheckpoint: resumeToken1 }, afterReset);
    });

    void it.each([
      { label: 'another position', expectedCheckpoint: resumeToken1 },
      { label: 'null', expectedCheckpoint: null },
    ])(
      'returns MISMATCH and leaves stored checkpoint unchanged when expectedCheckpoint is $label',
      async ({ label, expectedCheckpoint }) => {
        const checkpointer = mongoDBCheckpointer();
        const resetProcessorId = `processor-reset-mongodb-occ-mismatch-${label}`;

        await storeProcessorCheckpoint(client, {
          processorId: resetProcessorId,
          lastStoredCheckpoint: null,
          newCheckpoint: resumeToken3,
          version: 1,
        });

        const resetResult = await checkpointer.reset(
          {
            processorId: resetProcessorId,
            toPosition: 'BEGINNING',
            expectedCheckpoint,
          },
          context(),
        );
        const afterReset = await checkpointer.read(
          { processorId: resetProcessorId },
          context(),
        );

        assertDeepEqual({ success: false, reason: 'MISMATCH' }, resetResult);
        assertDeepEqual({ lastCheckpoint: resumeToken3 }, afterReset);
      },
    );

    void it('succeeds when expectedCheckpoint matches the stored checkpoint', async () => {
      const checkpointer = mongoDBCheckpointer();
      const resetProcessorId = 'processor-reset-mongodb-occ-match';

      await storeProcessorCheckpoint(client, {
        processorId: resetProcessorId,
        lastStoredCheckpoint: null,
        newCheckpoint: resumeToken3,
        version: 1,
      });

      const resetResult = await checkpointer.reset(
        {
          processorId: resetProcessorId,
          toPosition: resumeToken1,
          expectedCheckpoint: resumeToken3,
        },
        context(),
      );
      const afterReset = await checkpointer.read(
        { processorId: resetProcessorId },
        context(),
      );

      assertDeepEqual(
        {
          success: true,
          newCheckpoint: resumeToken1,
        },
        resetResult,
      );
      assertDeepEqual({ lastCheckpoint: resumeToken1 }, afterReset);
    });

    void it('causes a subsequent store using the pre-reset checkpoint to return MISMATCH', async () => {
      const checkpointer = mongoDBCheckpointer();
      const resetProcessorId = 'processor-reset-mongodb-stale-store';

      await storeProcessorCheckpoint(client, {
        processorId: resetProcessorId,
        lastStoredCheckpoint: null,
        newCheckpoint: resumeToken2,
        version: 1,
      });
      await checkpointer.reset(
        { processorId: resetProcessorId, toPosition: resumeToken1 },
        context(),
      );

      const staleStore = await storeProcessorCheckpoint(client, {
        processorId: resetProcessorId,
        lastStoredCheckpoint: resumeToken2,
        newCheckpoint: resumeToken3,
        version: 1,
      });
      const storedAfter = await checkpointer.read(
        { processorId: resetProcessorId },
        context(),
      );

      assertDeepEqual({ success: false, reason: 'MISMATCH' }, staleStore);
      assertDeepEqual({ lastCheckpoint: resumeToken1 }, storedAfter);
    });

    void it('returns MISMATCH when storing with non-null lastStoredCheckpoint for a missing document', async () => {
      const result = await storeProcessorCheckpoint(client, {
        processorId: 'processor-reset-mongodb-missing-doc',
        lastStoredCheckpoint: resumeToken1,
        newCheckpoint: resumeToken3,
        version: 1,
      });

      assertDeepEqual({ success: false, reason: 'MISMATCH' }, result);
    });
  });
});
