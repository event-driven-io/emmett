# Progress: reentrant lifecycle calls

Question: what happens when a user hook/listener run during a component's stop/close calls the same component's close/stop/start and awaits it.

## Checked

- Dumbo singletonPool + dualPool + taskProcessing (local copy of Emmett's guards), Emmett taskProcessor stop. Saved in raw/.
- Fastify 5.12.9 / avvio 9.3.1: source (close queue, concurrency 1) + experiment (awaited close inside onClose/preClose hangs; process exits with pending promise when nothing else keeps the loop). Docs silent. Issues: avvio#57 (close more than once), nothing on nested close.
- NestJS: 12.7.2 shares the in-flight shutdown promise (PR #17625, #18021); experiment shows awaited close inside onModuleDestroy / beforeApplicationShutdown / onApplicationShutdown hangs. 11.1.14 reruns the sequence on every nested call (experiment). Issue #16439.

- .NET Generic Host: source (StopApplication lock + CTS, Host.StopAsync has no guard) + experiment with Microsoft.Extensions.Hosting 10.0.16. Issue dotnet/extensions#1363 (related self-wait). No issue found on nested StopAsync.
- Spring 7.1.1: source (ReentrantLock + closed CAS, tryLockForShutdown) + Java experiment. Issues #31811, #36260 (System.exit deadlock).
- Node.js v24.12.0: net.js/_http_server.js source + docs + experiment (close in 'close' listener re-emits 'close'). No issue found.
- BullMQ 6.7.15: source + experiment with Redis in Docker ('closed' listener: same promise; 'closing' listener: second full close).

- pg-boss 12.42.2: source + docs + experiment (stop in 'stopped' gets in-flight promise; start restarts).
- Graphile Worker 0.18.1: source + docs + experiment (stop in 'stop' / pool events rejects "Runner is already stopped").
- KafkaJS 2.2.4: source + experiment with Kafka 3.9.1 in Docker; issue #1168 (stop inside eachBatch hangs).
- findings.md written. Docker containers used for experiments are stopped.

## Left

- Nothing. Not checked: Bun/Deno behaviour of process.getBuiltinModule for Dumbo; Spring start() side effects inside close hooks.
