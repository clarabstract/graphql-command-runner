// How the format turns a key of an entity spec into a name in the schema or the database.

/** The field for the property `key`. */
export const camelCase = (key: string) => key.replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase());

/** The enum value for the state or value `key`. */
export const screamingSnakeCase = (key: string) => key.replaceAll('-', '_').toUpperCase();

/** The table for the entity `key`. */
export const snakeCase = (key: string) => key.replaceAll('-', '_');

/** The argument that takes the version, or versions, an edit was based on. */
export const VERSION_ARGUMENT = 'expectedVersion';
