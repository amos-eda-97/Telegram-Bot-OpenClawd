# MCP Polygon → MySQL loader (market_data)

This MCP server fetches **Polygon.io aggregates** and loads them into your local MySQL table:

- DB: `quinfinite_data`
- Table: `market_data`

## Tools

- `load_market_data`
  - asks for: `ticker`, `timeframe`, `from`, `to`
  - fetches aggs from Polygon
  - inserts into MySQL
  - optional: `overwriteExisting` to delete+replace rows in the overlapping timestamp range

- `market_data_latest`
  - quick check for the latest candle for a ticker

## Configure

Set env vars in your MCP client (Cursor `mcp.json`):

- `POLYGON_API_KEY` (required)
- `MYSQL_HOST` (default 127.0.0.1)
- `MYSQL_PORT` (default 3306)
- `MYSQL_USER` (required)
- `MYSQL_PASSWORD` (optional)

## Build

```bash
cd mcp-polygon-market-loader
npm install
npm run build
```

## Cursor example

```json
{
  "mcpServers": {
    "polygonMarketLoader": {
      "transport": "stdio",
      "command": "node",
      "args": [
        "C:/Users/Amos/.openclaw/workspace/mcp-polygon-market-loader/dist/index.js"
      ],
      "env": {
        "POLYGON_API_KEY": "<set-me>",
        "MYSQL_HOST": "127.0.0.1",
        "MYSQL_PORT": "3306",
        "MYSQL_USER": "root",
        "MYSQL_PASSWORD": "",
        "MYSQL_DATABASE": "quinfinite_data"
      }
    }
  }
}
```

## Notes / safety

- This tool writes to `market_data`.
- By default it **does not overwrite** existing rows; it will query for existing timestamps and skip them.
- If you want clean reloads for a range, use `overwriteExisting: true`.

**Recommendation:** add a unique index on `(ticker, timeframe, timestamp)` to make ingestion safer and faster.
