import mysql from "mysql2/promise";
import {
  McpServer,
  ResourceTemplate,
} from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

/**
 * Read-only MCP server for a specific MySQL database/table:
 *   DB: quinfinite_data
 *   Table: financial_data
 *
 * Configure via env vars:
 *   MYSQL_HOST (default: 127.0.0.1)
 *   MYSQL_PORT (default: 3306)
 *   MYSQL_USER (required)
 *   MYSQL_PASSWORD (optional)
 *   MYSQL_DATABASE (default: quinfinite_data)
 *
 * Optional:
 *   MYSQL_SSL ("true"/"false")
 */

const DB_DEFAULT = "quinfinite_data";
const TABLE_DEFAULT = "financial_data";
const VIEW_PREFIX = "v_timmy_";

function envBool(name: string, def = false): boolean {
  const v = process.env[name];
  if (v == null) return def;
  return ["1", "true", "yes", "on"].includes(v.toLowerCase());
}

function assertReadOnlySelect(sql: string) {
  // Very conservative: allow only a single SELECT (or WITH ... SELECT)
  // Disallow semicolons to avoid stacking statements.
  const s = sql.trim();
  if (s.includes(";")) {
    throw new Error("Only single-statement SELECT queries are allowed (no semicolons).");
  }
  const lower = s.toLowerCase();
  const ok = lower.startsWith("select ") || lower.startsWith("with ");
  if (!ok) {
    throw new Error("Only read-only SELECT queries are allowed.");
  }
  // Basic denylist for obvious writes.
  const deny = [
    "insert ",
    "update ",
    "delete ",
    "drop ",
    "alter ",
    "truncate ",
    "create table",
    "create database",
    "create procedure",
    "create function",
    "create trigger",
    "replace ",
    "grant ",
    "revoke ",
    "call ",
    "load_file",
    "into outfile",
    "into dumpfile",
  ];
  if (deny.some((kw) => lower.includes(kw))) {
    throw new Error("Query contains a potentially unsafe keyword; only SELECT is allowed.");
  }
}

function assertSimpleIdentifier(name: string) {
  if (!/^[A-Za-z0-9_]+$/.test(name)) {
    throw new Error("Identifier must match ^[A-Za-z0-9_]+$ (letters, numbers, underscore)");
  }
}

async function createPool() {
  const host = process.env.MYSQL_HOST ?? "127.0.0.1";
  const port = Number(process.env.MYSQL_PORT ?? "3306");
  const user = process.env.MYSQL_USER;
  const password = process.env.MYSQL_PASSWORD;
  const database = process.env.MYSQL_DATABASE ?? DB_DEFAULT;
  const sslEnabled = envBool("MYSQL_SSL", false);

  if (!user) throw new Error("MYSQL_USER is required");

  return mysql.createPool({
    host,
    port,
    user,
    password,
    database,
    waitForConnections: true,
    connectionLimit: 5,
    enableKeepAlive: true,
    ssl: sslEnabled ? { rejectUnauthorized: false } : undefined,
  });
}

const server = new McpServer({
  name: "mcp-mysql-financial-data",
  version: "0.1.0",
});

const poolPromise = createPool();

server.tool(
  "financial_data_schema",
  "Describe columns + indexes for quinfinite_data.financial_data",
  {
    database: z.string().default(DB_DEFAULT).describe("Database name"),
    table: z.string().default(TABLE_DEFAULT).describe("Table name"),
  },
  async ({ database, table }) => {
    const pool = await poolPromise;

    // INFORMATION_SCHEMA works across databases; still keep it read-only.
    const [cols] = await pool.query(
      `SELECT COLUMN_NAME, DATA_TYPE, IS_NULLABLE, COLUMN_DEFAULT, COLUMN_KEY, EXTRA
       FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
       ORDER BY ORDINAL_POSITION`,
      [database, table]
    );

    const [idx] = await pool.query(
      `SELECT INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME, INDEX_TYPE
       FROM INFORMATION_SCHEMA.STATISTICS
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
       ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
      [database, table]
    );

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({ database, table, columns: cols, indexes: idx }, null, 2),
        },
      ],
    };
  }
);

server.tool(
  "financial_data_sample",
  "Fetch a small sample of rows from quinfinite_data.financial_data (read-only)",
  {
    limit: z.number().int().min(1).max(200).default(25),
    orderBy: z.string().optional().describe("Optional column name to order by (identifier only)"),
    orderDir: z.enum(["ASC", "DESC"]).default("DESC"),
  },
  async ({ limit, orderBy, orderDir }) => {
    const pool = await poolPromise;

    // Avoid SQL injection: only allow simple identifier characters for orderBy.
    let orderClause = "";
    if (orderBy) {
      if (!/^[A-Za-z0-9_]+$/.test(orderBy)) {
        throw new Error("orderBy must be a simple column identifier");
      }
      orderClause = ` ORDER BY \`${orderBy}\` ${orderDir}`;
    }

    const sql = `SELECT * FROM \`${TABLE_DEFAULT}\`${orderClause} LIMIT ?`;
    const [rows] = await pool.query(sql, [limit]);

    return {
      content: [{ type: "text", text: JSON.stringify(rows, null, 2) }],
    };
  }
);

server.tool(
  "financial_data_query",
  "Run a read-only SELECT against quinfinite_data.financial_data. (SELECT-only, no semicolons)",
  {
    sql: z
      .string()
      .describe(
        `A single SELECT (or WITH..SELECT). The table is ${DB_DEFAULT}.${TABLE_DEFAULT}. Example: SELECT * FROM financial_data LIMIT 10`
      ),
    params: z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])).default([]),
    maxRows: z.number().int().min(1).max(1000).default(500),
  },
  async ({ sql, params, maxRows }) => {
    assertReadOnlySelect(sql);

    const pool = await poolPromise;

    // Force a LIMIT if the query doesn't have one (naive but practical).
    const lower = sql.toLowerCase();
    const hasLimit = /\blimit\b/.test(lower);
    const finalSql = hasLimit ? sql : `${sql} LIMIT ${maxRows}`;

    const [rows] = await pool.query(finalSql, params as any[]);

    // mysql2 returns RowDataPacket[]; just JSON it.
    return {
      content: [{ type: "text", text: JSON.stringify(rows, null, 2) }],
    };
  }
);

server.tool(
  "create_view",
  `Create or replace a view (name must start with ${VIEW_PREFIX}). View definition must be SELECT-only.`,
  {
    name: z
      .string()
      .describe(`View name. Must start with ${VIEW_PREFIX} and match ^[A-Za-z0-9_]+$`),
    selectSql: z
      .string()
      .describe(
        `A single SELECT (or WITH..SELECT) statement used as the view definition. No semicolons.`
      ),
    database: z.string().default(DB_DEFAULT).describe("Database to create the view in"),
  },
  async ({ name, selectSql, database }) => {
    if (!name.startsWith(VIEW_PREFIX)) {
      throw new Error(`View name must start with ${VIEW_PREFIX}`);
    }
    assertSimpleIdentifier(name);
    assertReadOnlySelect(selectSql);

    const pool = await poolPromise;

    // CREATE VIEW is allowed; still doesn't modify base tables.
    const sql = `CREATE OR REPLACE VIEW \`${database}\`.\`${name}\` AS ${selectSql}`;
    await pool.query(sql);

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({ ok: true, database, view: name }, null, 2),
        },
      ],
    };
  }
);

server.tool(
  "list_views",
  `List views in a database (optionally filtered to prefix ${VIEW_PREFIX}).`,
  {
    database: z.string().default(DB_DEFAULT),
    onlyTimmyViews: z.boolean().default(true),
  },
  async ({ database, onlyTimmyViews }) => {
    const pool = await poolPromise;

    const where = onlyTimmyViews ? "AND TABLE_NAME LIKE ?" : "";
    const params = onlyTimmyViews ? [database, `${VIEW_PREFIX}%`] : [database];

    const [views] = await pool.query(
      `SELECT TABLE_NAME AS view_name
       FROM INFORMATION_SCHEMA.VIEWS
       WHERE TABLE_SCHEMA = ? ${where}
       ORDER BY TABLE_NAME`,
      params as any[]
    );

    return {
      content: [{ type: "text", text: JSON.stringify(views, null, 2) }],
    };
  }
);

server.tool(
  "query_view",
  `Query a view (read-only). By default only allows views with prefix ${VIEW_PREFIX}.`,
  {
    name: z.string().describe("View name"),
    database: z.string().default(DB_DEFAULT),
    limit: z.number().int().min(1).max(2000).default(200),
    onlyTimmyViews: z.boolean().default(true),
  },
  async ({ name, database, limit, onlyTimmyViews }) => {
    assertSimpleIdentifier(name);
    if (onlyTimmyViews && !name.startsWith(VIEW_PREFIX)) {
      throw new Error(`Only ${VIEW_PREFIX}* views are allowed by default`);
    }

    const pool = await poolPromise;
    const [rows] = await pool.query(
      `SELECT * FROM \`${database}\`.\`${name}\` LIMIT ?`,
      [limit]
    );

    return {
      content: [{ type: "text", text: JSON.stringify(rows, null, 2) }],
    };
  }
);

// Optional MCP resources for convenience.
server.resource(
  "financial-data-schema-resource",
  new ResourceTemplate("mysql://schema/{database}/{table}", { list: undefined }),
  async (uri, { database, table }) => {
    const pool = await poolPromise;
    const [cols] = await pool.query(
      `SELECT COLUMN_NAME, DATA_TYPE, IS_NULLABLE, COLUMN_DEFAULT, COLUMN_KEY, EXTRA
       FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
       ORDER BY ORDINAL_POSITION`,
      [database, table]
    );

    return {
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify({ database, table, columns: cols }, null, 2),
        },
      ],
    };
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error("MCP MySQL server failed:", err);
  process.exit(1);
});
