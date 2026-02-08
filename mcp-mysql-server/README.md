# MCP MySQL server (quinfinite_data.financial_data)

This is a small **MCP server** that exposes **read-only** access to a local MySQL table:

- Database: `quinfinite_data`
- Table: `financial_data`

It provides MCP tools for:
- `financial_data_schema` (columns + indexes)
- `financial_data_sample` (grab N sample rows)
- `financial_data_query` (SELECT-only query runner)

## Setup

```bash
cd mcp-mysql-server
npm install
npm run build
```

## Configure MySQL connection

Set environment variables:

- `MYSQL_HOST` (default `127.0.0.1`)
- `MYSQL_PORT` (default `3306`)
- `MYSQL_USER` (**required**)
- `MYSQL_PASSWORD` (optional)
- `MYSQL_DATABASE` (default `quinfinite_data`)
- `MYSQL_SSL` (`true`/`false`, default `false`)

## Run

```bash
# Windows PowerShell example
$env:MYSQL_USER="root"
$env:MYSQL_PASSWORD="..."
$env:MYSQL_HOST="127.0.0.1"
$env:MYSQL_DATABASE="quinfinite_data"

node dist/index.js
```

## Add to an MCP client

Most MCP clients accept a command to spawn the server (stdio).
Example (conceptual):

```json
{
  "mcpServers": {
    "mysqlFinancial": {
      "command": "node",
      "args": ["C:/Users/Amos/.openclaw/workspace/mcp-mysql-server/dist/index.js"],
      "env": {
        "MYSQL_HOST": "127.0.0.1",
        "MYSQL_PORT": "3306",
        "MYSQL_USER": "root",
        "MYSQL_PASSWORD": "YOUR_PASSWORD",
        "MYSQL_DATABASE": "quinfinite_data"
      }
    }
  }
}
```

## Notes / Safety

- `financial_data_query` only allows a **single** `SELECT` (or `WITH ... SELECT`) statement.
- Semicolons are blocked to prevent stacked statements.
- If the query doesn’t include `LIMIT`, the server appends one (default max 500 rows).

If you want richer, safer query helpers (e.g., `get_by_symbol`, `get_date_range`, etc.), tell me what columns exist in `financial_data` and I’ll add typed tools.
