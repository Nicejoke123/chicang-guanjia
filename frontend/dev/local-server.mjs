// Local development server (Node) — runs the real functions/handler.mjs against an
// in-memory fake Supabase client persisted to dev/local-store.json, with REAL upstream
// market APIs. This validates application logic only; it is not a cloud database test.
import { createServer } from "node:http";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { handleApp } from "../../functions/handler.mjs";

const STORE_PATH = fileURLToPath(new URL("./local-store.json", import.meta.url));

let store = {};
try { store = JSON.parse(await readFile(STORE_PATH, "utf8")); } catch { store = {}; }
let saveTimer = null;
const persist = () => {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => writeFile(STORE_PATH, JSON.stringify(store)).catch(() => {}), 150);
};
const table = (name) => (store[name] ??= []);

function makeQueryRaw(name) {
  const state = { kind: "select", filters: [], order: null, limit: null, range: null, cols: "*", payload: null, returnSelect: false };
  const apply = (rows) => rows.filter((r) => state.filters.every(([k, v]) => {
    if (k.startsWith("in:")) return v.includes(r[k.slice(3)]);
    if (k.startsWith("gte:")) return r[k.slice(4)] >= v;
    return r[k] === v;
  }));
  const run = async () => {
    if (state.kind === "insert") {
      const rows = Array.isArray(state.payload) ? state.payload : [state.payload];
      table(name).push(...structuredClone(rows));
      persist();
      return { data: state.returnSelect ? rows : [], error: null };
    }
    const all = table(name);
    const hit = apply(structuredClone(all));
    if (state.kind === "update") {
      const byId = new Map(all.map((r) => [r.id, r]));
      for (const row of hit) Object.assign(byId.get(row.id), structuredClone(state.payload));
      persist();
      return { data: state.returnSelect ? hit : [], error: null };
    }
    if (state.kind === "delete") {
      const hitIds = new Set(hit.map((r) => r.id));
      store[name] = all.filter((r) => !hitIds.has(r.id));
      persist();
      return { data: state.returnSelect ? hit : [], error: null };
    }
    let data = hit;
    if (state.order) {
      const { col, asc } = state.order;
      data = [...data].sort((a, b) => {
        const av = a[col], bv = b[col];
        const cmp = typeof av === "number" && typeof bv === "number" ? av - bv : String(av ?? "").localeCompare(String(bv ?? ""));
        return asc ? cmp : -cmp;
      });
    }
    if (state.range) data = data.slice(state.range[0], state.range[1] + 1);
    if (state.limit != null) data = data.slice(0, state.limit);
    if (state.cols !== "*") {
      const cols = state.cols.split(",").map((c) => c.trim());
      data = data.map((r) => Object.fromEntries(cols.filter((c) => c in r).map((c) => [c, r[c]])));
    }
    return { data, error: null };
  };
  const q = {
    eq(col, val) { state.filters.push([col, val]); return q; },
    in(col, vals) { state.filters.push([`in:${col}`, vals]); return q; },
    gte(col, val) { state.filters.push([`gte:${col}`, (r) => r[col] >= val]); return q; },
    order(col, opts) { state.order = { col, asc: opts?.ascending !== false }; return q; },
    limit(n) { state.limit = n; return q; },
    range(a, b) { state.range = [a, b]; return q; },
    select(cols) { state.cols = cols ?? "*"; if (state.kind !== "select") state.returnSelect = true; return q; },
    insert(payload) { state.kind = "insert"; state.payload = payload; return q; },
    update(payload) { state.kind = "update"; state.payload = payload; return q; },
    delete() { state.kind = "delete"; return q; },
    single() { return run().then((r) => ({ data: r.data?.[0] ?? null, error: r.data?.length === 1 ? null : { message: "no single row" } })); },
    maybeSingle() { return run().then((r) => ({ data: r.data?.[0] ?? null, error: null })); },
    then(res, rej) { return run().then(res, rej); },
  };
  return q;
}
const supabase = { from: (name) => makeQueryRaw(name) };

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host ?? "127.0.0.1"}`);
  if (!url.pathname.startsWith("/functions/v1/app")) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
    return;
  }
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const request = new Request(url.href, {
    method: req.method,
    headers: req.headers,
    body: ["POST", "PUT", "PATCH", "DELETE"].includes(req.method) && chunks.length ? new Uint8Array(Buffer.concat(chunks)) : undefined,
  });
  let response;
  try {
    response = await handleApp({ request, supabase });
  } catch (err) {
    console.error("[local-handler-error]", err);
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "local_internal", ok: false }));
    return;
  }
  const body = await response.text();
  res.writeHead(response.status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(body);
});

server.listen(8000, "127.0.0.1", () => {
  console.log("local fixture API (NOT cloud database) at http://127.0.0.1:8000/functions/v1/app");
});
