import { assertFalse, asyncAwaiter } from '@event-driven-io/emmett';
import { once } from 'node:events';
import { describe, it, onTestFinished } from 'vitest';
import { getApplication, startAPI } from '.';

void describe('startAPI on process shutdown', () => {
  void it('stops the server when the process receives SIGTERM', async () => {
    const server = startAPI(getApplication({ apis: [] }), { port: 0 });
    const closed = asyncAwaiter();
    server.on('close', () => closed.resolve());
    onTestFinished(() => {
      if (server.listening) server.close();
    });
    await once(server, 'listening');

    process.emit('SIGTERM');
    await closed.wait;

    assertFalse(server.listening);
  });
});
