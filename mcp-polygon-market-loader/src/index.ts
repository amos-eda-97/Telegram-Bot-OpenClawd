import mysql from "mysql2/promise";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const DB = "quinfinite_data";
const TABLE = "market_data";

function env(name: string, def?: string): string | undefined {
  const v = process.env[name];
  return v == null || v === "" ? def : v;
}

function envInt(name: string, def: number): number {
  const v = process.env[name];
  if (v == null || v === "") return def;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Invalid ${name}`);
  return n;
}

function assertTicker(ticker: string) {
  if (!/^[A-Za-z0-9.\-]+$/.test(ticker)) {
    throw new Error("Ticker contains invalid characters");
  }
}

function normalizeTimeframe(tf: string): { multiplier: number; timespan: "minute" | "hour" | "day" } {
  // Accept: "1min", "5min", "15min", "30min", "1hour", "1day".
  const m = tf.trim().toLowerCase();
  const match = m.match(/^([0-9]+)(min|hour|day)s?$/);
  if (!match) throw new Error("Invalid timeframe. Use like 5min, 15min, 1hour, 1day");
  const multiplier = Number(match[1]);
  const unit = match[2];
  if (!Number.isFinite(multiplier) || multiplier <= 0) throw new Error("Invalid timeframe multiplier");
  if (unit === "min") return { multiplier, timespan: "minute" };
  if (unit === "hour") return { multiplier, timespan: "hour" };
  return { multiplier, timespan: "day" };
}

function toDateString(d: string): string {
  // Polygon accepts YYYY-MM-DD; also accepts timestamps but keep simple.
  // Allow either YYYY-MM-DD or ISO datetime; convert to YYYY-MM-DD when possible.
  const s = d.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  // ISO-like
  const dt = new Date(s);
  if (Number.isNaN(dt.getTime())) throw new Error("Invalid date/time. Use YYYY-MM-DD or ISO datetime.");
  // Use date portion in UTC
  const yyyy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(dt.getUTCDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

async function createPool() {
  const host = env("MYSQL_HOST", "127.0.0.1")!;
  const port = envInt("MYSQL_PORT", 3306);
  const user = env("MYSQL_USER");
  const password = env("MYSQL_PASSWORD");

  if (!user) throw new Error("MYSQL_USER is required");

  return mysql.createPool({
    host,
    port,
    user,
    password,
    database: DB,
    waitForConnections: true,
    connectionLimit: 5,
    enableKeepAlive: true,
  });
}

type PolygonAgg = {
  t: number; // ms since epoch
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
};

type PolygonAggsResponse = {
  status: string;
  ticker?: string;
  results?: PolygonAgg[];
  next_url?: string;
  request_id?: string;
  error?: string;
};

async function polygonFetchAllAggs(params: {
  apiKey: string;
  ticker: string;
  timeframe: string;
  from: string;
  to: string;
  adjusted: boolean;
}): Promise<{ results: PolygonAgg[]; requestUrls: string[] }>
{
  const { multiplier, timespan } = normalizeTimeframe(params.timeframe);
  const from = toDateString(params.from);
  const to = toDateString(params.to);

  const base = `https://api.polygon.io/v2/aggs/ticker/${encodeURIComponent(
    params.ticker
  )}/range/${multiplier}/${timespan}/${from}/${to}`;

  const requestUrls: string[] = [];
  const results: PolygonAgg[] = [];

  let url = new URL(base);
  url.searchParams.set("adjusted", params.adjusted ? "true" : "false");
  url.searchParams.set("sort", "asc");
  url.searchParams.set("limit", "50000");
  url.searchParams.set("apiKey", params.apiKey);

  // Follow next_url pagination if present.
  while (true) {
    requestUrls.push(url.toString().replace(params.apiKey, "***"));
    const resp = await fetch(url);
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      throw new Error(`Polygon HTTP ${resp.status}: ${text.slice(0, 300)}`);
    }
    const json = (await resp.json()) as PolygonAggsResponse;
    if (json.status !== "OK" && json.status !== "DELAYED") {
      throw new Error(json.error || `Polygon status not OK: ${json.status}`);
    }
    if (Array.isArray(json.results)) results.push(...json.results);

    if (!json.next_url) break;

    // next_url does NOT include apiKey; add it.
    const next = new URL(json.next_url);
    next.searchParams.set("apiKey", params.apiKey);
    url = next;
  }

  return { results, requestUrls };
}

async function upsertAggsToMySql(opts: {
  pool: mysql.Pool;
  ticker: string;
  timeframe: string;
  aggs: PolygonAgg[];
  jobId?: string;
  overwriteExisting: boolean;
}) {
  const { pool, ticker, timeframe, aggs, jobId, overwriteExisting } = opts;

  if (aggs.length === 0) return { affected: 0 };

  // IMPORTANT: For true timestamp-level overwrite behavior, add a UNIQUE index on
  // (ticker, timeframe, timestamp). Then we can use ON DUPLICATE KEY UPDATE.

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const chunkSize = 500;
    let affected = 0;

    for (let i = 0; i < aggs.length; i += chunkSize) {
      const chunk = aggs.slice(i, i + chunkSize);

      const values: any[] = [];
      const placeholders: string[] = [];

      for (const a of chunk) {
        // MySQL DATETIME string in UTC
        const dt = new Date(a.t);
        const yyyy = dt.getUTCFullYear();
        const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
        const dd = String(dt.getUTCDate()).padStart(2, "0");
        const hh = String(dt.getUTCHours()).padStart(2, "0");
        const mi = String(dt.getUTCMinutes()).padStart(2, "0");
        const ss = String(dt.getUTCSeconds()).padStart(2, "0");
        const dateStr = `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss}`;

        placeholders.push("(?,?,?,?,?,?,?,?,?,?)");
        values.push(
          jobId ?? null,
          ticker,
          timeframe,
          a.t,
          dateStr,
          a.o,
          a.h,
          a.l,
          a.c,
          Math.trunc(a.v)
        );
      }

      const insertBase =
        `INSERT INTO \`${TABLE}\` (job_id, ticker, timeframe, timestamp, date, open, high, low, close, volume)` +
        ` VALUES ${placeholders.join(",")}`;

      const sql = overwriteExisting
        ?
          // Overwrite existing points if unique index exists.
          insertBase +
          ` ON DUPLICATE KEY UPDATE` +
          ` job_id=VALUES(job_id),` +
          ` date=VALUES(date),` +
          ` open=VALUES(open),` +
          ` high=VALUES(high),` +
          ` low=VALUES(low),` +
          ` close=VALUES(close),` +
          ` volume=VALUES(volume)`
        : insertBase;

      const [res] = await conn.query(sql, values);
      // @ts-expect-error mysql2 typings
      affected += typeof res?.affectedRows === "number" ? res.affectedRows : 0;
    }

    await conn.commit();
    return { affected };
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
}

const server = new McpServer({
  name: "mcp-polygon-market-loader",
  version: "0.1.0",
});

const poolPromise = createPool();

server.tool(
  "load_market_data",
  "Fetch Polygon aggregates and load them into local MySQL quinfinite_data.market_data",
  {
    ticker: z.string().describe("Ticker symbol, e.g. NVDA"),
    timeframe: z.string().describe("Timeframe like 5min, 15min, 1hour, 1day"),
    from: z.string().describe("Start date/time (YYYY-MM-DD or ISO)"),
    to: z.string().describe("End date/time (YYYY-MM-DD or ISO)"),
    adjusted: z.boolean().default(true),
    overwriteExisting: z
      .boolean()
      .default(true)
      .describe(
        "If true, overwrite existing rows for the same (ticker,timeframe,timestamp) using ON DUPLICATE KEY UPDATE (requires a UNIQUE index)."
      ),
    jobId: z.string().optional().describe("Optional job_id label stored with inserted rows"),
  },
  async ({ ticker, timeframe, from, to, adjusted, overwriteExisting, jobId }) => {
    assertTicker(ticker);

    const apiKey = env("POLYGON_API_KEY");
    if (!apiKey) {
      throw new Error(
        "POLYGON_API_KEY is not set. Set it in the MCP server env (Cursor mcp.json env) rather than in prompts."
      );
    }

    const { results, requestUrls } = await polygonFetchAllAggs({
      apiKey,
      ticker,
      timeframe,
      from,
      to,
      adjusted,
    });

    const pool = await poolPromise;
    const write = await upsertAggsToMySql({
      pool,
      ticker,
      timeframe,
      aggs: results,
      jobId,
      overwriteExisting,
    });

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              ok: true,
              ticker,
              timeframe,
              from,
              to,
              adjusted,
              fetchedAggs: results.length,
              db: write,
              polygonRequests: requestUrls,
            },
            null,
            2
          ),
        },
      ],
    };
  }
);

server.tool(
  "market_data_latest",
  "Get the latest candle in market_data for a ticker (optionally timeframe)",
  {
    ticker: z.string(),
    timeframe: z.string().optional(),
  },
  async ({ ticker, timeframe }) => {
    assertTicker(ticker);
    const pool = await poolPromise;
    const [rows] = await pool.query(
      timeframe
        ? `SELECT * FROM \`${TABLE}\` WHERE ticker=? AND timeframe=? ORDER BY date DESC LIMIT 1`
        : `SELECT * FROM \`${TABLE}\` WHERE ticker=? ORDER BY date DESC LIMIT 1`,
      timeframe ? [ticker, timeframe] : [ticker]
    );
    return { content: [{ type: "text", text: JSON.stringify(rows, null, 2) }] };
  }
);

function getArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx === -1) return undefined;
  return process.argv[idx + 1];
}

async function runOnceFromCli() {
  const ticker = getArg("--ticker");
  const timeframe = getArg("--timeframe");
  const from = getArg("--from");
  const to = getArg("--to");

  if (!ticker || !timeframe || !from || !to) {
    throw new Error(
      "Missing args. Usage: node dist/index.js --run --ticker NVDA --timeframe 5min --from 2026-02-01 --to 2026-02-06"
    );
  }

  const adjusted = (getArg("--adjusted") ?? "true").toLowerCase() !== "false";
  const overwriteExisting = (getArg("--overwriteExisting") ?? "true").toLowerCase() !== "false";
  const jobId = getArg("--jobId");

  assertTicker(ticker);

  const apiKey = env("POLYGON_API_KEY");
  if (!apiKey) throw new Error("POLYGON_API_KEY is not set");

  const { results } = await polygonFetchAllAggs({
    apiKey,
    ticker,
    timeframe,
    from,
    to,
    adjusted,
  });

  const pool = await poolPromise;
  const write = await upsertAggsToMySql({
    pool,
    ticker,
    timeframe,
    aggs: results,
    jobId,
    overwriteExisting,
  });

  // Don't print the apiKey; just summary.
  console.log(
    JSON.stringify(
      {
        ok: true,
        mode: "run",
        ticker,
        timeframe,
        from,
        to,
        adjusted,
        fetchedAggs: results.length,
        db: write,
      },
      null,
      2
    )
  );
}

async function main() {
  if (process.argv.includes("--run")) {
    await runOnceFromCli();
    return;
  }

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("MCP Polygon loader failed:", err);
  process.exit(1);
});
