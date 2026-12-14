# @event-driven-io/emmett-testcontainers

Testcontainers integration for running PostgreSQL, MongoDB and EventStoreDB in Docker containers during integration and end-to-end testing.

## Purpose

This package starts the databases Emmett supports in Docker, with the versions Emmett is tested against. Each database also has a shared container that the whole test run can reuse.

Each database has its own entry: `/postgresql`, `/mongodb` and `/esdb`. You install only the dependencies of the databases you use.

## Key Concepts

| Concept                          | Description                                                                                       |
| -------------------------------- | ------------------------------------------------------------------------------------------------- |
| **Container helpers**            | `get…Container` creates a container with Emmett's defaults, `get…StartedContainer` also starts it |
| **Shared Container**             | One started container per database that every holder reuses until the last one releases it        |
| **EventStoreDBContainer**        | A configured Docker container wrapper extending Testcontainers' `GenericContainer`                |
| **StartedEventStoreDBContainer** | A running container instance providing connection strings and client access                       |
| **Architecture Detection**       | Automatic selection of the EventStoreDB image for x86 or ARM64 systems                            |

## Installation

Install the package using your preferred package manager:

```bash
npm add @event-driven-io/emmett-testcontainers
# or
pnpm add @event-driven-io/emmett-testcontainers
# or
yarn add @event-driven-io/emmett-testcontainers
```

Then install the peer dependency of each database you test with:

```bash
npm add @testcontainers/postgresql # for /postgresql
npm add @testcontainers/mongodb # for /mongodb
npm add @eventstore/db-client # for /esdb
```

## Quick Start

### PostgreSQL

```typescript
import { getPostgreSQLStartedContainer } from '@event-driven-io/emmett-testcontainers/postgresql';
import { getPostgreSQLEventStore } from '@event-driven-io/emmett-postgresql';

const container = await getPostgreSQLStartedContainer();

try {
  const eventStore = getPostgreSQLEventStore(container.getConnectionUri());

  // Use the event store in your tests
} finally {
  await container.stop();
}
```

Pass a version to use another PostgreSQL image: `getPostgreSQLStartedContainer({ version: '17.6' })`. `getPostgreSQLContainer` returns the container without starting it, so you can configure it further with Testcontainers' methods.

### MongoDB

```typescript
import { getMongoDBStartedContainer } from '@event-driven-io/emmett-testcontainers/mongodb';
import { getMongoDBEventStore } from '@event-driven-io/emmett-mongodb';

const container = await getMongoDBStartedContainer();

try {
  const eventStore = getMongoDBEventStore({
    connectionString: container.getConnectionString(),
  });

  // Use the event store in your tests
} finally {
  await container.stop();
}
```

`getMongoDBContainer` and the `version` option work the same way as for PostgreSQL.

### EventStoreDB

Start a container, run your tests, and stop it:

```typescript
import { getEventStoreDBStartedContainer } from '@event-driven-io/emmett-testcontainers/esdb';
import { jsonEvent } from '@eventstore/db-client';

// Start the container
const container = await getEventStoreDBStartedContainer();

try {
  // Get a client connected to the container
  const client = container.getClient();

  // Use the client for your tests
  const result = await client.appendToStream(
    'my-stream',
    jsonEvent({ type: 'UserCreated', data: { userId: '123', name: 'Alice' } }),
  );

  console.log('Event appended:', result.success);
} finally {
  // Always stop the container when done
  await container.stop();
}
```

### Shared Container for Test Suites

Use the shared container to avoid starting a new container for each test. Each database has its own pair of functions:

| Database     | Get                                    | Release                                    |
| ------------ | -------------------------------------- | ------------------------------------------ |
| PostgreSQL   | `getSharedPostgreSQLTestContainer()`   | `releaseSharedPostgreSQLTestContainer()`   |
| MongoDB      | `getSharedMongoDBTestContainer()`      | `releaseSharedMongoDBTestContainer()`      |
| EventStoreDB | `getSharedEventStoreDBTestContainer()` | `releaseSharedEventStoreDBTestContainer()` |

The first call starts the container, and later calls in the same process return the same one. Call release once for every get: the container stops when the last holder releases it. To share one container across test files, start it in your test runner's global setup.

```typescript
import {
  getSharedEventStoreDBTestContainer,
  releaseSharedEventStoreDBTestContainer,
} from '@event-driven-io/emmett-testcontainers/esdb';
import { describe, it, after } from 'node:test';

describe('My Event Store Tests', () => {
  after(async () => {
    // Release the shared container after all tests
    await releaseSharedEventStoreDBTestContainer();
  });

  it('should append events', async () => {
    const container = await getSharedEventStoreDBTestContainer();
    const client = container.getClient();

    // Your test logic here
  });

  it('should read events', async () => {
    const container = await getSharedEventStoreDBTestContainer();
    const client = container.getClient();

    // Your test logic here
  });
});
```

## How-to Guides

### Share Containers Across the Whole Test Run

Start the shared container in your test runner's global setup. For example, with Vitest:

```typescript
// globalSetup.ts
import {
  getSharedPostgreSQLTestContainer,
  releaseSharedPostgreSQLTestContainer,
} from '@event-driven-io/emmett-testcontainers/postgresql';
import type { TestProject } from 'vitest/node';

export const setup = async (project: TestProject) => {
  const container = await getSharedPostgreSQLTestContainer();
  project.provide('connectionString', container.getConnectionUri());
};

export const teardown = () => releaseSharedPostgreSQLTestContainer();
```

### Configure EventStoreDB Container Options

Customize the container behavior using `EventStoreDBContainerOptions`:

```typescript
import { getEventStoreDBStartedContainer } from '@event-driven-io/emmett-testcontainers/esdb';

const container = await getEventStoreDBStartedContainer({
  disableProjections: false, // Enable EventStoreDB projections (default: false)
  isSecure: false, // Run without TLS (default: false)
  useFileStorage: true, // Persist data to disk instead of memory
  withReuse: true, // Reuse container across test runs (Testcontainers feature)
});
```

### Use a Custom EventStoreDB Image

Specify a different EventStoreDB image:

```typescript
import { getEventStoreDBStartedContainer } from '@event-driven-io/emmett-testcontainers/esdb';

const container = await getEventStoreDBStartedContainer({
  image: 'eventstore/eventstore:23.10.0-bookworm-slim',
});
```

### Get Connection String for External Clients

If you need to connect with your own client configuration:

```typescript
const container = await getEventStoreDBStartedContainer();

// Get the connection string with mapped port
const connectionString = container.getConnectionString();
// Returns: esdb://localhost:32768?tls=false (port is dynamically mapped)

// Use with your own client setup
import { EventStoreDBClient } from '@eventstore/db-client';
const client = EventStoreDBClient.connectionString(connectionString);
```

### Use getEventStoreDBTestClient Helper

For simple test setups with optional Testcontainers support:

```typescript
import { getEventStoreDBTestClient } from '@event-driven-io/emmett-testcontainers/esdb';

// Use Testcontainers
const client = await getEventStoreDBTestClient(true);

// Or connect to a local EventStoreDB instance (localhost:2113)
const localClient = await getEventStoreDBTestClient(false);
```

## API Reference

### PostgreSQL and MongoDB

From `@event-driven-io/emmett-testcontainers/postgresql` and `@event-driven-io/emmett-testcontainers/mongodb`:

| Function                                        | Description                                                                  |
| ----------------------------------------------- | ---------------------------------------------------------------------------- |
| `getPostgreSQLContainer({ version })`           | Creates a PostgreSQL container, `postgres:18.1` by default                   |
| `getPostgreSQLStartedContainer({ version })`    | Creates and starts it                                                        |
| `getSharedPostgreSQLTestContainer()`            | Gets or starts the shared PostgreSQL container                               |
| `releaseSharedPostgreSQLTestContainer()`        | Releases it; the last release stops it                                       |
| `getPgBouncerStartedContainer(options?)`        | Starts PostgreSQL behind PgBouncer with configurable pool-mode aliases       |
| `getPgBouncerClusterStartedContainer(options?)` | Starts PostgreSQL behind session and transaction PgBouncer wildcard sidecars |
| `getSharedPgBouncerTestContainer()`             | Gets or starts the shared PostgreSQL + PgBouncer cluster                     |
| `releaseSharedPgBouncerTestContainer()`         | Releases it; the last release stops it                                       |
| `getMongoDBContainer({ version })`              | Creates a MongoDB container, `mongo:8.0.38` by default                       |
| `getMongoDBStartedContainer({ version })`       | Creates and starts it                                                        |
| `getSharedMongoDBTestContainer()`               | Gets or starts the shared MongoDB container                                  |
| `releaseSharedMongoDBTestContainer()`           | Releases it; the last release stops it                                       |

The containers are Testcontainers' `PostgreSqlContainer` and `MongoDBContainer`.

### EventStoreDB Constants

| Constant                       | Value                      | Description                                  |
| ------------------------------ | -------------------------- | -------------------------------------------- |
| `EVENTSTOREDB_PORT`            | `2113`                     | Default EventStoreDB HTTP/gRPC port          |
| `EVENTSTOREDB_IMAGE_NAME`      | `'eventstore/eventstore'`  | Docker image name                            |
| `EVENTSTOREDB_IMAGE_TAG`       | `'24.10.17-bookworm-slim'` | x86 image tag                                |
| `EVENTSTOREDB_ARM64_IMAGE_TAG` | `'24.10.17-alpha-arm64v8'` | ARM64 image tag                              |
| `EVENTSTOREDB_DEFAULT_IMAGE`   | Auto-detected              | Full image name based on system architecture |

### EventStoreDBContainerOptions

Configuration options for the container:

| Option               | Type      | Default | Description                                         |
| -------------------- | --------- | ------- | --------------------------------------------------- |
| `disableProjections` | `boolean` | `false` | When `true`, disables EventStoreDB projections      |
| `isSecure`           | `boolean` | `false` | When `true`, enables TLS security                   |
| `useFileStorage`     | `boolean` | `false` | When `true`, uses file storage instead of in-memory |
| `withReuse`          | `boolean` | `false` | When `true`, enables Testcontainers reuse feature   |

### EventStoreDB Container Functions

From `@event-driven-io/emmett-testcontainers/esdb`:

| Function                                   | Description                                                             |
| ------------------------------------------ | ----------------------------------------------------------------------- |
| `getEventStoreDBContainer(options)`        | Creates an `EventStoreDBContainer`; `options.image` overrides the image |
| `getEventStoreDBStartedContainer(options)` | Creates and starts it                                                   |

### EventStoreDBContainer

Extends Testcontainers' `GenericContainer` with EventStoreDB-specific configuration.

```typescript
class EventStoreDBContainer extends GenericContainer {
  constructor(
    image?: string, // Default: EVENTSTOREDB_DEFAULT_IMAGE
    options?: EventStoreDBContainerOptions, // Default: defaultEventStoreDBContainerOptions
  );

  start(): Promise<StartedEventStoreDBContainer>;
}
```

### StartedEventStoreDBContainer

A running EventStoreDB container with access methods.

```typescript
class StartedEventStoreDBContainer extends AbstractStartedContainer {
  getConnectionString(): string; // Returns esdb:// connection string
  getClient(): EventStoreDBClient; // Returns configured client instance
}
```

### Shared Container Functions

Functions for sharing a single EventStoreDB container across tests:

| Function                                   | Description                                       |
| ------------------------------------------ | ------------------------------------------------- |
| `getSharedEventStoreDBTestContainer()`     | Gets or creates the shared container instance     |
| `getSharedTestEventStoreDBClient()`        | Gets a client from the shared container           |
| `releaseSharedEventStoreDBTestContainer()` | Decrements usage count; stops container when zero |

### getEventStoreDBTestClient

Helper function for quick test setup:

```typescript
function getEventStoreDBTestClient(
  useTestContainers?: boolean, // Default: false
): Promise<EventStoreDBClient>;
```

## Dependencies

| Package                      | Purpose                                                            |
| ---------------------------- | ------------------------------------------------------------------ |
| `testcontainers`             | Docker container management and lifecycle                          |
| `@testcontainers/postgresql` | PostgreSQL container (optional peer dependency, for `/postgresql`) |
| `@testcontainers/mongodb`    | MongoDB container (optional peer dependency, for `/mongodb`)       |
| `@eventstore/db-client`      | EventStoreDB client (optional peer dependency, for `/esdb`)        |
