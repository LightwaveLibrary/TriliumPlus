import Database, { type Database as DatabaseType } from "better-sqlite3";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";

/** Where the copies made before an upgrade go, inside `DATA_DIR`. */
export const BACKUP_FOLDER = "backups";
/** The copies kept of each database. */
const BACKUPS_KEPT = 3;

interface SchemaObject {
    type: "table" | "index";
    name: string;
    sql: string;
}

/**
 * Brings `<dataDir>/<name>.db` to `schema`, a list of `CREATE TABLE` and `CREATE INDEX` statements. It
 * compares the two and only adds what the database lacks: tables, columns and indexes. It never drops,
 * renames or rewrites anything, and leaves alone what it doesn't know, so an older version can still open
 * the database afterwards.
 *
 * A database that holds tables already is copied to `backups/` first. The changes are one transaction, so
 * a failure leaves the database as it was.
 */
export function upgradeSchema(db: DatabaseType, schema: string, dataDir: string, name: string) {
    const statements = missingStatements(db, schema);
    if (!statements.length) return;

    let copy: string | undefined;
    try {
        if (schemaObjects(db).length) copy = backUp(db, dataDir, name);
        db.transaction(() => {
            for (const statement of statements) db.exec(statement);
        }).immediate();
    } catch (error) {
        throw new Error(`${name}.db could not be upgraded, so it was left as it was.${copy ? ` A copy is in ${copy}.` : ""}`, { cause: error });
    }
    if (copy) {
        console.log(`[gateway] upgraded ${name}.db (${statements.length} changes). The copy from before is ${copy}`);
        removeOldBackups(dataDir, name);
    }
}

/** The statements that add what `db` lacks of `schema`, in the order they must run. */
function missingStatements(db: DatabaseType, schema: string): string[] {
    const wanted = readSchema(schema);
    const existing = new Set(schemaObjects(db).map((object) => object.name));
    const tables: string[] = [], columns: string[] = [], indexes: string[] = [];
    for (const { type, name, sql, columnNames } of wanted) {
        if (type === "index") {
            if (!existing.has(name)) indexes.push(sql);
        } else if (!existing.has(name)) {
            tables.push(sql);
        } else {
            const present = new Set(columnsOf(db, name));
            for (const column of columnNames) {
                if (!present.has(column)) columns.push(`ALTER TABLE ${name} ADD COLUMN ${columnDefinition(sql, column)}`);
            }
        }
    }
    // An index can be on a new column.
    return [ ...tables, ...columns, ...indexes ];
}

/** Lets SQLite itself read the schema, in an empty database in memory. */
function readSchema(schema: string): (SchemaObject & { columnNames: string[] })[] {
    const reference = new Database(":memory:");
    try {
        reference.exec(schema);
        return schemaObjects(reference).map((object) => ({ ...object, columnNames: columnsOf(reference, object.name) }));
    } finally {
        reference.close();
    }
}

/** The tables and indexes of a database, without those that SQLite makes by itself. */
function schemaObjects(db: DatabaseType): SchemaObject[] {
    return db.prepare("SELECT type, name, sql FROM sqlite_master WHERE type IN ('table', 'index') AND name NOT LIKE 'sqlite~_%' ESCAPE '~' ORDER BY rowid").all() as SchemaObject[];
}

function columnsOf(db: DatabaseType, table: string): string[] {
    return (db.prepare("SELECT name FROM pragma_table_info(?)").all(table) as { name: string }[]).map((column) => column.name);
}

/** The definition of a column as written in `CREATE TABLE`, with its default, checks and references. */
function columnDefinition(createTable: string, column: string): string {
    const body = createTable.slice(createTable.indexOf("(") + 1, createTable.lastIndexOf(")"));
    const definitions = [ "" ];
    let depth = 0;
    for (const char of body) {
        if (char === "," && depth === 0) {
            definitions.push("");
            continue;
        }
        if (char === "(") depth++;
        if (char === ")") depth--;
        definitions[definitions.length - 1] += char;
    }
    const definition = definitions.map((text) => text.trim()).find((text) => text.split(/\s/, 1)[0] === column);
    if (!definition) throw new Error(`No definition of the column ${column}.`);
    return definition;
}

/** Copies the database, including what is still in its write-ahead log. */
function backUp(db: DatabaseType, dataDir: string, name: string): string {
    const folder = path.join(dataDir, BACKUP_FOLDER);
    mkdirSync(folder, { recursive: true });
    const file = path.join(folder, `${name}-${new Date().toISOString().replace(/[:.]/g, "-")}.db`);
    try {
        db.prepare("VACUUM INTO ?").run(file);
    } catch (error) {
        rmSync(file, { force: true });
        throw error;
    }
    return file;
}

function removeOldBackups(dataDir: string, name: string) {
    const folder = path.join(dataDir, BACKUP_FOLDER);
    const copies = readdirSync(folder).filter((file) => file.startsWith(`${name}-`) && file.endsWith(".db")).sort();
    for (const file of copies.slice(0, -BACKUPS_KEPT)) rmSync(path.join(folder, file), { force: true });
}
