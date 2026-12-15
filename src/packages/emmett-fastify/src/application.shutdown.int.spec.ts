import { InMemorySQLiteDatabase } from '@event-driven-io/dumbo/sqlite3';
import {
  assertFalse,
  assertRejects,
  asyncAwaiter,
  exitOnShutdown,
  onShutdown,
} from '@event-driven-io/emmett';
import { pongoClient } from '@event-driven-io/pongo';
import { pongoDriver as sqlite3PongoDriver } from '@event-driven-io/pongo/sqlite3';
import { describe, it, onTestFinished } from 'vitest';
import { getApplication, startAPI } from '.';

// #region fastify-graceful-shutdown
const startApplication = async (port: number) => {
  const readStore = pongoClient({
    connectionString: InMemorySQLiteDatabase,
    driver: sqlite3PongoDriver,
  });
  onShutdown(() => readStore.close(), { stage: 'resources' });

  const app = await getApplication({});
  await startAPI(app, { port });

  return { app, readStore };
};
// #endregion fastify-graceful-shutdown

void describe('startAPI on process shutdown', () => {
  void it('stops the server when the process receives SIGTERM', async () => {
    const app = await getApplication({});
    const closed = asyncAwaiter();
    app.server.on('close', () => closed.resolve());
    onTestFinished(() => app.close());
    await startAPI(app, { port: 0 });

    process.emit('SIGTERM');
    await closed.wait;

    assertFalse(app.server.listening);
  });

  void it('closes a resource registered for the resources step after the server has stopped', async () => {
    const { app, readStore } = await startApplication(0);
    onTestFinished(() => app.close());
    const carts = readStore.db().collection<{ name: string }>('carts');
    await carts.insertOne({ name: 'cart' });
    const resourcesClosing = asyncAwaiter<boolean>();
    onTestFinished(
      onShutdown(() => resourcesClosing.resolve(app.server.listening), {
        stage: 'resources',
      }),
    );

    process.emit('SIGTERM');
    const listeningWhenResourcesClosed = await resourcesClosing.wait;

    assertFalse(listeningWhenResourcesClosed);
    await assertRejects(carts.findOne({}), (error: Error) =>
      error.message.includes('pool has been closed'),
    );
  });

  // Skipped because process.exit would end the Vitest worker. It still compiles, so the documented call follows API changes.
  void it.skip('exits the process after the shutdown steps', async () => {
    // #region fastify-exit-on-shutdown
    exitOnShutdown({ timeoutInMs: 10_000 });

    const app = await getApplication({});
    await startAPI(app, { port: 3000 });
    // #endregion fastify-exit-on-shutdown
  });
});
