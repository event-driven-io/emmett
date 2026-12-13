import {
  ObservabilityScope,
  ObservabilitySpec,
} from '@event-driven-io/almanac';
import {
  assertDeepEqual,
  EmmettAttributes,
  EmmettSpans,
  EmmettTelemetryNaming,
} from '@event-driven-io/emmett';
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

    assertDeepEqual(result, {
      success: true,
      newCheckpoint: resumeToken1,
    });
  });

  void it('should store successfully a new checkpoint expecting the previous token', async () => {
    const result = await storeProcessorCheckpoint(client, {
      processorId,
      lastStoredCheckpoint: resumeToken1,
      newCheckpoint: resumeToken2,
      version: 2,
    });

    assertDeepEqual(result, {
      success: true,
      newCheckpoint: resumeToken2,
    });
  });

  void it('it returns IGNORED when the newCheckpoint is the same or earlier than the lastProcessedPosition', async () => {
    const result = await storeProcessorCheckpoint(client, {
      processorId,
      lastStoredCheckpoint: resumeToken2,
      newCheckpoint: resumeToken1,
      version: 3,
    });

    assertDeepEqual(result, {
      success: false,
      reason: 'IGNORED',
    });
  });

  void it('it returns MISMATCH when the lastProcessedPosition is not the one that is currently stored', async () => {
    const result = await storeProcessorCheckpoint(client, {
      processorId,
      lastStoredCheckpoint: resumeToken1,
      newCheckpoint: resumeToken3,
      version: 3,
    });

    assertDeepEqual(result, {
      success: false,
      reason: 'MISMATCH',
    });
  });

  void it('it can save a checkpoint with a specific partition', async () => {
    const result = await storeProcessorCheckpoint(client, {
      processorId,
      lastStoredCheckpoint: null,
      newCheckpoint: resumeToken1,
      partition: 'partition-2',
      version: 1,
    });

    assertDeepEqual(result, {
      success: true,
      newCheckpoint: resumeToken1,
    });
  });

  void it('it can read a position of a processor with the default partition', async () => {
    const result = await readProcessorCheckpoint(client, {
      processorId,
    });

    assertDeepEqual(result, { lastCheckpoint: resumeToken2 });
  });

  void it('it can read a position of a processor with a defined partition', async () => {
    const result = await readProcessorCheckpoint(client, {
      processorId,
      partition: 'partition-2',
    });

    assertDeepEqual(result, { lastCheckpoint: resumeToken1 });
  });

  void it('resets stored checkpoint to an explicit position and to BEGINNING and emits INTERNAL reset span', async () => {
    const checkpointer = mongoDBCheckpointer();
    const resetProcessorId = 'processor-reset-mongodb';
    const unknownBeginning = 'processor-reset-unknown-beginning';
    const unknownExplicit = 'processor-reset-unknown-explicit';
    const context = {
      session: { client },
      storage: { type: 'INLINE_COLLECTIONS' },
    } as unknown as MongoDBProcessorHandlerContext;

    await storeProcessorCheckpoint(client, {
      processorId: resetProcessorId,
      lastStoredCheckpoint: null,
      newCheckpoint: resumeToken3,
      version: 1,
    });

    const resetToPos1 = await checkpointer.reset(
      { processorId: resetProcessorId, toPosition: resumeToken1 },
      context,
    );
    assertDeepEqual(resetToPos1, { lastCheckpoint: resumeToken1 });
    assertDeepEqual(
      await checkpointer.read({ processorId: resetProcessorId }, context),
      { lastCheckpoint: resumeToken1 },
    );

    const resetDefault = await checkpointer.reset(
      { processorId: resetProcessorId },
      context,
    );
    assertDeepEqual(resetDefault, { lastCheckpoint: null });
    assertDeepEqual(
      await checkpointer.read({ processorId: resetProcessorId }, context),
      { lastCheckpoint: null },
    );

    await checkpointer.reset(
      { processorId: resetProcessorId, toPosition: resumeToken1 },
      context,
    );

    const resetBeginning = await checkpointer.reset(
      { processorId: resetProcessorId, toPosition: 'BEGINNING' },
      context,
    );
    assertDeepEqual(resetBeginning, { lastCheckpoint: null });
    assertDeepEqual(
      await checkpointer.read({ processorId: resetProcessorId }, context),
      { lastCheckpoint: null },
    );

    assertDeepEqual(
      await checkpointer.reset({ processorId: unknownBeginning }, context),
      { lastCheckpoint: null },
    );
    assertDeepEqual(
      await checkpointer.read({ processorId: unknownBeginning }, context),
      { lastCheckpoint: null },
    );

    const naming = {
      ...EmmettTelemetryNaming,
      externalNames: ['almanac.scope.main'],
    };

    await ObservabilitySpec.for({ naming })((config) =>
      ObservabilityScope({
        ...config,
        attributePrefix: 'emmett',
      }),
    )
      .when((observability) =>
        observability.startScope(EmmettSpans.processor.start, (scope) =>
          checkpointer.reset(
            { processorId: unknownExplicit, toPosition: resumeToken1 },
            {
              ...context,
              observabilityScope: scope,
            },
          ),
        ),
      )
      .then(({ spans }) => {
        spans
          .hasSingleSpanNamed(EmmettSpans.processor.checkpoint.reset.operation)
          .hasKind('internal')
          .hasAttributes({
            [EmmettAttributes.processor.id]: unknownExplicit,
            [EmmettAttributes.processor.checkpoint.last]: resumeToken1,
          })
          .hasNoAttributeStartingWith('messaging.');
      });

    assertDeepEqual(
      await checkpointer.read({ processorId: unknownExplicit }, context),
      { lastCheckpoint: resumeToken1 },
    );
  });
});
