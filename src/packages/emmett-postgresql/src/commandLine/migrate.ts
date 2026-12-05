import {
  consoleLogger,
  EmmettLogEvents,
  LogEvent,
} from '@event-driven-io/emmett';
import { Command } from 'commander';

const log = consoleLogger();

interface MigrateRunOptions {
  collection: string[];
  connectionString: string;
  config?: string;
  dryRun?: boolean;
}

interface MigrateSqlOptions {
  print?: boolean;
  write?: string;
  collection: string[];
}

export const migrateCommand = new Command('migrate').description(
  'Manage database migrations',
);

migrateCommand
  .command('run')
  .description('Run database migrations')
  .option(
    '-cs, --connectionString <string>',
    'Connection string for the database',
  )
  // .option(
  //   '-col, --collection <name>',
  //   'Specify the collection name',
  //   (value: string, previous: string[]) => {
  //     // Accumulate collection names into an array (explicitly typing `previous` as `string[]`)
  //     return previous.concat([value]);
  //   },
  //   [] as string[],
  // )
  .option('-dr, --dryRun', 'Perform dry run without commiting changes', false)
  .action((options: MigrateRunOptions) => {
    //const { collection, dryRun } = options;
    const connectionString =
      options.connectionString ?? process.env.DB_CONNECTION_STRING;
    //let collectionNames: string[];

    if (!connectionString) {
      log(
        LogEvent.error(
          { eventName: EmmettLogEvents.migration.invalidOptions },
          'Error: Connection string is required. Provide it either as a "--connectionString" parameter or through the DB_CONNECTION_STRING environment variable.',
        ),
      );
      process.exit(1);
    }

    log(
      LogEvent.info(
        { eventName: EmmettLogEvents.migration.completed },
        'Nothing has happened, but test was successful',
      ),
    );
    // if (options.config) {
    //   const config = await loadConfigFile(options.config);

    //   collectionNames = config.collections.map((c) => c.name);
    // } else if (collection) {
    //   collectionNames = collection;
    // } else {
    //   console.error(
    //     'Error: You need to provide at least one collection name. Provide it either through "--config" file or as a "--collection" parameter.',
    //   );
    //   process.exit(1);
    // }

    // const pool = dumbo({ connectionString });

    // const migrations = collectionNames.flatMap((collectionsName) =>
    //   pongoCollectionSchemaComponent(collectionsName).migrations({
    //     connector: 'PostgreSQL:pg', // TODO: Provide connector here
    //   }),
    // );

    // await runPostgreSQLMigrations(pool, migrations, {
    //   dryRun,
    // });
  });

migrateCommand
  .command('sql')
  .description('Generate SQL for database migration')
  // .option(
  //   '-col, --collection <name>',
  //   'Specify the collection name',
  //   (value: string, previous: string[]) => {
  //     // Accumulate collection names into an array (explicitly typing `previous` as `string[]`)
  //     return previous.concat([value]);
  //   },
  //   [] as string[],
  // )
  .option('--print', 'Print the SQL to the console (default)', true)
  //.option('--write <filename>', 'Write the SQL to a specified file')
  .action((options: MigrateSqlOptions) => {
    const { collection } = options;

    if (!collection) {
      log(
        LogEvent.error(
          { eventName: EmmettLogEvents.migration.invalidOptions },
          'Error: You need to provide at least one collection name is required. Provide it either as a "col" parameter.',
        ),
      );
      process.exit(1);
    }

    log(
      LogEvent.info(
        { eventName: EmmettLogEvents.migration.completed },
        'Nothing has happened, but test was successful!',
      ),
    );
    // const coreMigrations = migrationTableSchemaComponent.migrations({
    //   connector: 'PostgreSQL:pg',
    // });
    // const migrations = [
    //   ...coreMigrations,
    //   ...collection.flatMap((collectionsName) =>
    //     pongoCollectionSchemaComponent(collectionsName).migrations({
    //       connector: 'PostgreSQL:pg', // TODO: Provide connector here
    //     }),
    //   ),
    // ];

    // console.log('Printing SQL:');
    // console.log(combineMigrations(...migrations));
  });
