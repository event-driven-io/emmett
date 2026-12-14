import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import {
  GenericContainer,
  Network,
  Wait,
  type StartedNetwork,
  type StartedTestContainer,
} from 'testcontainers';
import { getPostgreSQLContainer } from './postgreSQLContainer';

export const PGBOUNCER_DEFAULT_IMAGE = 'edoburu/pgbouncer:v1.26.1-p0';
export const PGBOUNCER_PORT = 5432;

export type PgBouncerPoolMode = 'session' | 'transaction';

export type PgBouncerDatabaseConfig = {
  alias: string;
  database: string;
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
    .map(
      ({ alias, database, poolMode, poolSize }) =>
        `${alias} = host=pg port=5432 dbname=${database} pool_mode=${poolMode}${poolSize !== undefined ? ` pool_size=${poolSize}` : ''}`,
    )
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

const stopResources = async (resources: {
  pgBouncerContainer?: StartedTestContainer;
  postgresContainer?: StartedPostgreSqlContainer;
  network?: StartedNetwork;
}): Promise<void> => {
  const containerStops = await Promise.allSettled([
    resources.pgBouncerContainer?.stop(),
    resources.postgresContainer?.stop(),
  ]);
  const networkStop = await Promise.allSettled([resources.network?.stop()]);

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
      ...new Set(databases.map(({ database }) => database)),
    ].filter((database) => database !== defaultDatabase);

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

    const pgbouncerIni = buildPgBouncerIni({
      databases,
      username,
      maxClientConn,
      maxPreparedStatements,
      serverRoundRobin,
    });
    const userlistTxt = `"${username}" "${password}"\n`;

    pgBouncerContainer = await new GenericContainer(image)
      .withNetwork(network)
      .withNetworkAliases('pgbouncer')
      .withCopyContentToContainer([
        { content: pgbouncerIni, target: '/etc/pgbouncer/pgbouncer.ini' },
        { content: userlistTxt, target: '/etc/pgbouncer/userlist.txt' },
      ])
      .withExposedPorts(PGBOUNCER_PORT)
      .withWaitStrategy(Wait.forListeningPorts())
      .start();

    const pgHost = postgresContainer.getHost();
    const pgPort = postgresContainer.getMappedPort(5432);
    const bouncerHost = pgBouncerContainer.getHost();
    const bouncerPort = pgBouncerContainer.getMappedPort(PGBOUNCER_PORT);
    const defaultAlias = databases[0]!.alias;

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
        stopResources({ pgBouncerContainer, postgresContainer, network }),
    };
  } catch (error) {
    await stopResources({
      pgBouncerContainer,
      postgresContainer,
      network,
    }).catch(() => undefined);
    throw error;
  }
};
