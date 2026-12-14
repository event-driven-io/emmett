import {
  getPgBouncerClusterStartedContainer,
  getPgBouncerStartedContainer,
  getPostgreSQLStartedContainer,
  type PgBouncerClusterOptions,
} from '@event-driven-io/emmett-testcontainers/postgresql';
import { randomUUID } from 'crypto';
import pg from 'pg';
import { inject } from 'vitest';

declare module 'vitest' {
  export interface ProvidedContext {
    sharedPostgreSQLConnectionString: string;
    sharedPgBouncerSessionConnectionString: string;
    sharedPgBouncerTransactionConnectionString: string;
    sharedPgBouncerSessionAdminConnectionString: string;
    sharedPgBouncerTransactionAdminConnectionString: string;
  }
}

export type PostgreSQLConnectionMode =
  'direct' | 'pgbouncer:session' | 'pgbouncer:transaction';

export const postgreSQLConnectionModes: PostgreSQLConnectionMode[] = [
  'direct',
  'pgbouncer:session',
  'pgbouncer:transaction',
];

export const pgBouncerConnectionModes: Exclude<
  PostgreSQLConnectionMode,
  'direct'
>[] = ['pgbouncer:session', 'pgbouncer:transaction'];

export type PostgreSQLTestDatabase = {
  connectionString: string;
  directConnectionString: string;
  mode: PostgreSQLConnectionMode;
  connectionStringFor: (options?: { applicationName?: string }) => string;
  close: () => Promise<void>;
};

export type IsolatedPostgreSQLCluster = {
  createDatabase: (
    mode?: PostgreSQLConnectionMode,
  ) => Promise<PostgreSQLTestDatabase>;
  close: () => Promise<void>;
};

export const withApplicationName = (
  connectionString: string,
  applicationName?: string,
): string => {
  if (!applicationName) return connectionString;
  const url = new URL(connectionString);
  url.searchParams.set('application_name', applicationName);
  return url.toString();
};

const withDatabaseName = (
  serverConnectionString: string,
  databaseName: string,
): string => {
  const url = new URL(serverConnectionString);
  url.pathname = `/${databaseName}`;
  return url.toString();
};

const onClient = async <Result>(
  connectionString: string,
  handle: (client: pg.Client) => Promise<Result>,
): Promise<Result> => {
  const client = new pg.Client({ connectionString });
  await client.connect();

  try {
    return await handle(client);
  } finally {
    await client.end();
  }
};

const releasePgBouncerDatabase = async (
  adminConnectionString: string,
  databaseName: string,
): Promise<void> => {
  await onClient(adminConnectionString, async (client) => {
    const clients = await client.query<{ database: string }>('SHOW CLIENTS');
    const activeClients = clients.rows.filter(
      (row) => row.database === databaseName,
    );
    if (activeClients.length > 0) {
      throw new Error(
        `Database "${databaseName}" is being accessed by other users through PgBouncer (${activeClients.length} active client connection(s))`,
      );
    }

    const pools = await client.query<{ database: string }>('SHOW POOLS');
    if (pools.rows.some((row) => row.database === databaseName)) {
      await client.query(`KILL ${databaseName}`);
    }
  });
};

const createDatabaseOnServer = async (params: {
  directServerConnectionString: string;
  mode: PostgreSQLConnectionMode;
  pooledServerConnectionString?: string;
  adminConnectionString?: string;
}): Promise<PostgreSQLTestDatabase> => {
  const databaseName = `emmett_test_${randomUUID().replaceAll('-', '')}`;

  await onClient(params.directServerConnectionString, (client) =>
    client.query(`CREATE DATABASE "${databaseName}"`),
  );

  const directConnectionString = withDatabaseName(
    params.directServerConnectionString,
    databaseName,
  );
  const connectionString =
    params.mode === 'direct'
      ? directConnectionString
      : withDatabaseName(params.pooledServerConnectionString!, databaseName);

  return {
    connectionString,
    directConnectionString,
    mode: params.mode,
    connectionStringFor: (options) =>
      withApplicationName(connectionString, options?.applicationName),
    close: async () => {
      if (params.adminConnectionString) {
        await releasePgBouncerDatabase(
          params.adminConnectionString,
          databaseName,
        );
      }

      await onClient(params.directServerConnectionString, async (client) => {
        await client.query(`DROP DATABASE IF EXISTS "${databaseName}"`);
      });
    },
  };
};

/**
 * Gives the calling spec file its own database on the container shared by the
 * whole run. Creating a database costs milliseconds; starting a container costs
 * seconds, and starting one per file starts a dozen at once.
 *
 * Close every connection before calling `close`: the drop fails while the
 * database is still in use, which points at the spec that leaked it.
 *
 * Not for every spec: see {@link isolatedPostgreSQLDatabase}.
 */
export const sharedPostgreSQLDatabase = (
  mode: PostgreSQLConnectionMode = 'direct',
): Promise<PostgreSQLTestDatabase> => {
  const directServerConnectionString = inject(
    'sharedPostgreSQLConnectionString',
  );

  if (mode === 'direct') {
    return createDatabaseOnServer({ directServerConnectionString, mode });
  }

  const pooledServerConnectionString =
    mode === 'pgbouncer:session'
      ? inject('sharedPgBouncerSessionConnectionString')
      : inject('sharedPgBouncerTransactionConnectionString');
  const adminConnectionString =
    mode === 'pgbouncer:session'
      ? inject('sharedPgBouncerSessionAdminConnectionString')
      : inject('sharedPgBouncerTransactionAdminConnectionString');

  return createDatabaseOnServer({
    directServerConnectionString,
    mode,
    pooledServerConnectionString,
    adminConnectionString,
  });
};

/**
 * A whole container to itself, for the specs a separate database cannot
 * isolate. Our reads gate on `pg_snapshot_xmin(pg_current_snapshot())`, and
 * that horizon is held back by any open transaction anywhere in the cluster,
 * including in another database. So a spec that deliberately holds a
 * transaction open, or that asserts on when a commit becomes visible, both
 * disturbs and is disturbed by whatever else runs beside it.
 */
export const isolatedPostgreSQLDatabase = async (
  mode: PostgreSQLConnectionMode = 'direct',
): Promise<PostgreSQLTestDatabase> => {
  if (mode === 'direct') {
    const container = await getPostgreSQLStartedContainer();
    const connectionString = container.getConnectionUri();

    return {
      connectionString,
      directConnectionString: connectionString,
      mode,
      connectionStringFor: (options) =>
        withApplicationName(connectionString, options?.applicationName),
      close: async () => {
        await container.stop();
      },
    };
  }

  const poolMode = mode === 'pgbouncer:session' ? 'session' : 'transaction';
  const container = await getPgBouncerStartedContainer({
    databases: [
      {
        alias: 'postgres',
        database: 'postgres',
        poolMode,
        poolSize: poolMode === 'session' ? 20 : 2,
      },
    ],
    maxPreparedStatements: 0,
    serverRoundRobin: true,
  });
  const connectionString = container.getPooledConnectionString('postgres');

  return {
    connectionString,
    directConnectionString: container.getDirectConnectionString('postgres'),
    mode,
    connectionStringFor: (options) =>
      withApplicationName(connectionString, options?.applicationName),
    close: async () => {
      await container.stop();
    },
  };
};

export const isolatedPostgreSQLCluster = async (
  options?: PgBouncerClusterOptions,
): Promise<IsolatedPostgreSQLCluster> => {
  const cluster = await getPgBouncerClusterStartedContainer(options);

  return {
    createDatabase: (mode: PostgreSQLConnectionMode = 'direct') => {
      const directServerConnectionString = cluster.getDirectConnectionString();

      if (mode === 'direct') {
        return createDatabaseOnServer({ directServerConnectionString, mode });
      }

      const poolMode = mode === 'pgbouncer:session' ? 'session' : 'transaction';

      return createDatabaseOnServer({
        directServerConnectionString,
        mode,
        pooledServerConnectionString:
          cluster.getPooledConnectionString(poolMode),
        adminConnectionString: cluster.getAdminConnectionString(poolMode),
      });
    },
    close: () => cluster.stop(),
  };
};

export const countAdvisoryLocks = (
  directConnectionString: string,
): Promise<number> =>
  onClient(directConnectionString, async (client) => {
    const result = await client.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
    );
    return Number(result.rows[0]!.count);
  });
