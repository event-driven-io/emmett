import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import {
  GenericContainer,
  Network,
  Wait,
  type StartedNetwork,
  type StartedTestContainer,
} from 'testcontainers';
import { sharedContainer, type SharedContainer } from '../sharedContainer';
import { getPostgreSQLContainer } from './postgreSQLContainer';

export const PGBOUNCER_DEFAULT_IMAGE = 'edoburu/pgbouncer:v1.26.1-p0';
export const PGBOUNCER_PORT = 5432;

export type PgBouncerPoolMode = 'session' | 'transaction';

export type PgBouncerDatabaseConfig = {
  alias: string;
  database?: string;
  poolMode: PgBouncerPoolMode;
  poolSize?: number;
};

export type PgBouncerContainerOptions = {
  postgresVersion?: string;
  image?: string;
  username?: string;
  password?: string;
  defaultDatabase?: string;
  databases?: PgBouncerDatabaseConfig[];
  maxClientConn?: number;
  maxPreparedStatements?: number;
  serverRoundRobin?: boolean;
};

export type PgBouncerClusterOptions = {
  postgresVersion?: string;
  image?: string;
  username?: string;
  password?: string;
  defaultDatabase?: string;
  sessionPoolSize?: number;
  transactionPoolSize?: number;
  maxClientConn?: number;
  maxPreparedStatements?: number;
  serverRoundRobin?: boolean;
};

export type StartedPgBouncerContainer = {
  postgresContainer: StartedPostgreSqlContainer;
  pgBouncerContainer: StartedTestContainer;
  network: StartedNetwork;
  getDirectConnectionString: (
    database?: string,
    options?: { applicationName?: string },
  ) => string;
  getPooledConnectionString: (
    alias?: string,
    options?: { applicationName?: string },
  ) => string;
  getAdminConnectionString: () => string;
  stop: () => Promise<void>;
};

export type StartedPgBouncerCluster = {
  postgresContainer: StartedPostgreSqlContainer;
  sessionPgBouncerContainer: StartedTestContainer;
  transactionPgBouncerContainer: StartedTestContainer;
  network: StartedNetwork;
  getDirectConnectionString: (
    database?: string,
    options?: { applicationName?: string },
  ) => string;
  getPooledConnectionString: (
    mode: PgBouncerPoolMode,
    database?: string,
    options?: { applicationName?: string },
  ) => string;
  getAdminConnectionString: (mode: PgBouncerPoolMode) => string;
  stop: () => Promise<void>;
};

declare global {
  var emmettSharedPgBouncerTestContainer:
    SharedContainer<StartedPgBouncerCluster> | undefined;
}

const formatConnectionString = (params: {
  username: string;
  password: string;
  host: string;
  port: number;
  database: string;
  applicationName?: string;
}): string => {
  const url = new URL(
    `postgresql://${encodeURIComponent(params.username)}:${encodeURIComponent(params.password)}@${params.host}:${params.port}/${encodeURIComponent(params.database)}`,
  );

  if (params.applicationName) {
    url.searchParams.set('application_name', params.applicationName);
  }

  return url.toString();
};

const validateDatabases = (databases: PgBouncerDatabaseConfig[]): void => {
  if (databases.length === 0) {
    throw new Error(
      'At least one PgBouncer database configuration is required',
    );
  }

  const aliases = new Set<string>();
  for (const entry of databases) {
    if (aliases.has(entry.alias)) {
      throw new Error(`Duplicate PgBouncer database alias "${entry.alias}"`);
    }
    aliases.add(entry.alias);
  }
};

const buildPgBouncerIni = (params: {
  databases: PgBouncerDatabaseConfig[];
  username: string;
  maxClientConn: number;
  maxPreparedStatements: number;
  serverRoundRobin: boolean;
}): string => {
  const dbEntries = params.databases
    .map(({ alias, database, poolMode, poolSize }) => {
      const dbPart = database && database !== '*' ? ` dbname=${database}` : '';
      const poolSizePart =
        poolSize !== undefined ? ` pool_size=${poolSize}` : '';
      return `${alias} = host=pg port=5432${dbPart} pool_mode=${poolMode}${poolSizePart}`;
    })
    .join('\n');

  return [
    '[databases]',
    dbEntries,
    '',
    '[pgbouncer]',
    'listen_addr = 0.0.0.0',
    `listen_port = ${PGBOUNCER_PORT}`,
    'auth_type = scram-sha-256',
    'auth_file = /etc/pgbouncer/userlist.txt',
    `admin_users = ${params.username}`,
    `max_client_conn = ${params.maxClientConn}`,
    'default_pool_size = 2',
    `max_prepared_statements = ${params.maxPreparedStatements}`,
    `server_round_robin = ${params.serverRoundRobin ? 1 : 0}`,
    'ignore_startup_parameters = extra_float_digits',
    'application_name_add_host = 0',
    '',
  ].join('\n');
};

const startPgBouncerSidecar = (params: {
  image: string;
  network: StartedNetwork;
  networkAlias: string;
  username: string;
  password: string;
  databases: PgBouncerDatabaseConfig[];
  maxClientConn: number;
  maxPreparedStatements: number;
  serverRoundRobin: boolean;
}): Promise<StartedTestContainer> => {
  const pgbouncerIni = buildPgBouncerIni({
    databases: params.databases,
    username: params.username,
    maxClientConn: params.maxClientConn,
    maxPreparedStatements: params.maxPreparedStatements,
    serverRoundRobin: params.serverRoundRobin,
  });
  const userlistTxt = `"${params.username}" "${params.password}"\n`;

  return new GenericContainer(params.image)
    .withNetwork(params.network)
    .withNetworkAliases(params.networkAlias)
    .withCopyContentToContainer([
      { content: pgbouncerIni, target: '/etc/pgbouncer/pgbouncer.ini' },
      { content: userlistTxt, target: '/etc/pgbouncer/userlist.txt' },
    ])
    .withExposedPorts(PGBOUNCER_PORT)
    .withWaitStrategy(Wait.forListeningPorts())
    .start();
};

const stopResources = async (resources: {
  containers: Array<
    StartedTestContainer | StartedPostgreSqlContainer | undefined
  >;
  network?: StartedNetwork;
}): Promise<void> => {
  const containerStops = await Promise.allSettled(
    resources.containers
      .filter(
        (
          container,
        ): container is StartedTestContainer | StartedPostgreSqlContainer =>
          container !== undefined,
      )
      .map((container) => container.stop()),
  );
  const networkStop = resources.network
    ? await Promise.allSettled([resources.network.stop()])
    : [];

  const failures = [...containerStops, ...networkStop].filter(
    (result): result is PromiseRejectedResult => result.status === 'rejected',
  );

  if (failures.length > 0) {
    throw new AggregateError(
      failures.map((failure): unknown => failure.reason),
      'Failed to stop PgBouncer container',
    );
  }
};

export const getPgBouncerStartedContainer = async (
  options: PgBouncerContainerOptions = {},
): Promise<StartedPgBouncerContainer> => {
  const image = options.image ?? PGBOUNCER_DEFAULT_IMAGE;
  const username = options.username ?? 'postgres';
  const password = options.password ?? 'postgres';
  const defaultDatabase = options.defaultDatabase ?? 'postgres';
  const databases: PgBouncerDatabaseConfig[] = options.databases ?? [
    {
      alias: defaultDatabase,
      database: defaultDatabase,
      poolMode: 'transaction',
      poolSize: 2,
    },
  ];
  const maxClientConn = options.maxClientConn ?? 100;
  const maxPreparedStatements = options.maxPreparedStatements ?? 0;
  const serverRoundRobin = options.serverRoundRobin ?? true;

  validateDatabases(databases);

  const network = await new Network().start();
  let postgresContainer: StartedPostgreSqlContainer | undefined;
  let pgBouncerContainer: StartedTestContainer | undefined;

  try {
    const basePostgresContainer = options.postgresVersion
      ? getPostgreSQLContainer({ version: options.postgresVersion })
      : getPostgreSQLContainer();

    postgresContainer = await basePostgresContainer
      .withNetwork(network)
      .withNetworkAliases('pg')
      .withDatabase(defaultDatabase)
      .withUsername(username)
      .withPassword(password)
      .start();

    const uniqueDatabases = [
      ...new Set(
        databases
          .map(({ database }) => database)
          .filter(
            (database): database is string =>
              database !== undefined &&
              database !== '*' &&
              database !== defaultDatabase,
          ),
      ),
    ];

    for (const database of uniqueDatabases) {
      const execResult = await postgresContainer.exec([
        'psql',
        '-U',
        username,
        '-d',
        defaultDatabase,
        '-v',
        'ON_ERROR_STOP=1',
        '-c',
        `CREATE DATABASE "${database}"`,
      ]);

      if (execResult.exitCode !== 0) {
        throw new Error(
          `Failed to create database "${database}": ${execResult.output}`,
        );
      }
    }

    pgBouncerContainer = await startPgBouncerSidecar({
      image,
      network,
      networkAlias: 'pgbouncer',
      username,
      password,
      databases,
      maxClientConn,
      maxPreparedStatements,
      serverRoundRobin,
    });

    const pgHost = postgresContainer.getHost();
    const pgPort = postgresContainer.getMappedPort(5432);
    const bouncerHost = pgBouncerContainer.getHost();
    const bouncerPort = pgBouncerContainer.getMappedPort(PGBOUNCER_PORT);
    const defaultAlias =
      databases[0]!.alias === '*' ? defaultDatabase : databases[0]!.alias;

    return {
      postgresContainer,
      pgBouncerContainer,
      network,
      getDirectConnectionString: (
        database = defaultDatabase,
        connectionOptions,
      ) =>
        formatConnectionString({
          username,
          password,
          host: pgHost,
          port: pgPort,
          database,
          applicationName: connectionOptions?.applicationName,
        }),
      getPooledConnectionString: (alias = defaultAlias, connectionOptions) =>
        formatConnectionString({
          username,
          password,
          host: bouncerHost,
          port: bouncerPort,
          database: alias,
          applicationName: connectionOptions?.applicationName,
        }),
      getAdminConnectionString: () =>
        formatConnectionString({
          username,
          password,
          host: bouncerHost,
          port: bouncerPort,
          database: 'pgbouncer',
        }),
      stop: () =>
        stopResources({
          containers: [pgBouncerContainer, postgresContainer],
          network,
        }),
    };
  } catch (error) {
    await stopResources({
      containers: [pgBouncerContainer, postgresContainer],
      network,
    }).catch(() => undefined);
    throw error;
  }
};

export const getPgBouncerClusterStartedContainer = async (
  options: PgBouncerClusterOptions = {},
): Promise<StartedPgBouncerCluster> => {
  const image = options.image ?? PGBOUNCER_DEFAULT_IMAGE;
  const username = options.username ?? 'postgres';
  const password = options.password ?? 'postgres';
  const defaultDatabase = options.defaultDatabase ?? 'postgres';
  const sessionPoolSize = options.sessionPoolSize ?? 20;
  const transactionPoolSize = options.transactionPoolSize ?? 2;
  const maxClientConn = options.maxClientConn ?? 100;
  const maxPreparedStatements = options.maxPreparedStatements ?? 0;
  const serverRoundRobin = options.serverRoundRobin ?? true;

  const network = await new Network().start();
  let postgresContainer: StartedPostgreSqlContainer | undefined;
  let sessionPgBouncerContainer: StartedTestContainer | undefined;
  let transactionPgBouncerContainer: StartedTestContainer | undefined;

  try {
    const basePostgresContainer = options.postgresVersion
      ? getPostgreSQLContainer({ version: options.postgresVersion })
      : getPostgreSQLContainer();

    postgresContainer = await basePostgresContainer
      .withNetwork(network)
      .withNetworkAliases('pg')
      .withDatabase(defaultDatabase)
      .withUsername(username)
      .withPassword(password)
      .start();

    [sessionPgBouncerContainer, transactionPgBouncerContainer] =
      await Promise.all([
        startPgBouncerSidecar({
          image,
          network,
          networkAlias: 'pgbouncer-session',
          username,
          password,
          databases: [
            {
              alias: '*',
              poolMode: 'session',
              poolSize: sessionPoolSize,
            },
          ],
          maxClientConn,
          maxPreparedStatements,
          serverRoundRobin,
        }),
        startPgBouncerSidecar({
          image,
          network,
          networkAlias: 'pgbouncer-transaction',
          username,
          password,
          databases: [
            {
              alias: '*',
              poolMode: 'transaction',
              poolSize: transactionPoolSize,
            },
          ],
          maxClientConn,
          maxPreparedStatements,
          serverRoundRobin,
        }),
      ]);

    const pgHost = postgresContainer.getHost();
    const pgPort = postgresContainer.getMappedPort(5432);
    const bouncerByMode = {
      session: {
        host: sessionPgBouncerContainer.getHost(),
        port: sessionPgBouncerContainer.getMappedPort(PGBOUNCER_PORT),
      },
      transaction: {
        host: transactionPgBouncerContainer.getHost(),
        port: transactionPgBouncerContainer.getMappedPort(PGBOUNCER_PORT),
      },
    };

    return {
      postgresContainer,
      sessionPgBouncerContainer,
      transactionPgBouncerContainer,
      network,
      getDirectConnectionString: (
        database = defaultDatabase,
        connectionOptions,
      ) =>
        formatConnectionString({
          username,
          password,
          host: pgHost,
          port: pgPort,
          database,
          applicationName: connectionOptions?.applicationName,
        }),
      getPooledConnectionString: (
        mode,
        database = defaultDatabase,
        connectionOptions,
      ) =>
        formatConnectionString({
          username,
          password,
          host: bouncerByMode[mode].host,
          port: bouncerByMode[mode].port,
          database,
          applicationName: connectionOptions?.applicationName,
        }),
      getAdminConnectionString: (mode) =>
        formatConnectionString({
          username,
          password,
          host: bouncerByMode[mode].host,
          port: bouncerByMode[mode].port,
          database: 'pgbouncer',
        }),
      stop: () =>
        stopResources({
          containers: [
            sessionPgBouncerContainer,
            transactionPgBouncerContainer,
            postgresContainer,
          ],
          network,
        }),
    };
  } catch (error) {
    await stopResources({
      containers: [
        sessionPgBouncerContainer,
        transactionPgBouncerContainer,
        postgresContainer,
      ],
      network,
    }).catch(() => undefined);
    throw error;
  }
};

const sharedPgBouncer = sharedContainer(
  {
    get: () => globalThis.emmettSharedPgBouncerTestContainer,
    set: (shared) => {
      globalThis.emmettSharedPgBouncerTestContainer = shared;
    },
  },
  () => getPgBouncerClusterStartedContainer(),
);

export const getSharedPgBouncerTestContainer = sharedPgBouncer.acquire;

export const releaseSharedPgBouncerTestContainer = sharedPgBouncer.release;
