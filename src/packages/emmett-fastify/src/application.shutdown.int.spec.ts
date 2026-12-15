import { assertFalse, asyncAwaiter } from '@event-driven-io/emmett';
import { describe, it, onTestFinished } from 'vitest';
import { getApplication, startAPI } from '.';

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
});
