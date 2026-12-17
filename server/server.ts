import { analytics, createApp, getExecutionContext, getWarehouseId, server } from '@databricks/appkit';
import { z } from 'zod';

// Scope, set per bundle target (databricks.yml):
// - SHARE_PREFIX: shares (and, for the groups overlay and fixes, principals) the app looks at. "*" = all.
// - CATALOGS: comma-separated catalogs the app may read. "*" = every catalog the viewer can see.
// - READ_ONLY: "true" turns off every fix, for deployments over data the app must not change.
// Whatever the scope, every query runs as the viewer, so Unity Catalog still decides what they see.

// One Unity Catalog name part. UC forbids periods, spaces, slashes and control characters; commas are excluded
// too because the queries pass name lists comma-separated. Anything else is allowed (colons, &, non-Latin
// letters all occur on real metastores). Values are always bound as parameters or backtick-quoted.
const PART = '[^.\\s/,\\u0000-\\u001f\\u007f]{1,255}';
const name = new RegExp(`^${PART}$`, 'u');
const schemaKey = new RegExp(`^${PART}\\.${PART}$`, 'u');
const tableKey = new RegExp(`^${PART}\\.${PART}\\.${PART}$`, 'u');
/** Backtick-quotes one identifier part. */
const quote = (part: string) => `\`${part.replace(/`/g, '``')}\``;
// "*" means all (bundles cannot pass an empty value).
const PREFIX = (process.env.SHARE_PREFIX ?? 'pspd_demo_').trim().replace(/^\*$/, '');
if (PREFIX && !name.test(PREFIX)) throw new Error(`Invalid SHARE_PREFIX: ${PREFIX}`);
const CATALOGS = (process.env.CATALOGS ?? 'test_frm_catalog,pspd_demo_analytics')
  .split(',')
  .map((c) => c.trim())
  .filter((c) => c && c !== '*');
for (const c of CATALOGS) if (!name.test(c)) throw new Error(`Invalid catalog in CATALOGS: ${c}`);
const READ_ONLY = (process.env.READ_ONLY ?? 'false').trim().toLowerCase() === 'true';
const inScope = (n: string) => name.test(n) && n.startsWith(PREFIX);

type ShareItem = {
  share_name: string;
  recipient_sees_as: string;
  shared_object: string;
  history_sharing: string;
  cdf_shared: string;
  partitions: string;
  added_by: string;
  added_at: string;
};

// Remediation actions. Every identifier is validated against the demo scope and the SQL comes from
// fixed templates, so a request can only touch pspd_demo_ shares, recipients and groups, and tables
// in the demo schema. Statements run as the signed-in user: Unity Catalog decides whether they are
// allowed, and each change is audited under that user's name.
const ident = /^[a-z0-9_]+$/;
const Share = z.string().refine(inScope);
const Recipient = z.string().refine(inScope);
const Group = z.string().refine(inScope);
// Fully qualified table in one of the configured catalogs (any catalog when CATALOGS is empty).
const Table = z
  .string()
  .regex(/^[a-z0-9_]+\.[a-z0-9_]+\.[a-z0-9_]+$/)
  .refine((t) => CATALOGS.length === 0 || CATALOGS.includes(t.split('.')[0]));
const Alias = z.string().regex(/^[a-z0-9_]+\.[a-z0-9_]+$/);
const Privilege = z.enum(['SELECT', 'MODIFY']);
const RemediateBody = z.discriminatedUnion('action', [
  z.object({ action: z.literal('revoke_recipient'), share: Share, recipient: Recipient }),
  z.object({ action: z.literal('grant_recipient'), share: Share, recipient: Recipient }),
  z.object({ action: z.literal('revoke_group'), table: Table, group: Group, privileges: z.array(Privilege).min(1) }),
  z.object({ action: z.literal('grant_group'), table: Table, group: Group, privileges: z.array(Privilege).min(1) }),
  z.object({ action: z.literal('remove_table'), share: Share, alias: Alias }),
  z.object({
    action: z.literal('add_table'),
    share: Share,
    table: Table,
    alias: Alias,
    history: z.boolean(),
    partition: z
      .object({ column: z.string().regex(ident), value: z.string().regex(/^[A-Za-z0-9 _-]{1,64}$/) })
      .nullable(),
  }),
]);
type Remediation = z.infer<typeof RemediateBody>;

function remediationSql(b: Remediation): string {
  const privs = (p: string[]) => [...new Set(p)].join(', ');
  switch (b.action) {
    case 'revoke_recipient':
      return `REVOKE SELECT ON SHARE ${b.share} FROM RECIPIENT ${b.recipient}`;
    case 'grant_recipient':
      return `GRANT SELECT ON SHARE ${b.share} TO RECIPIENT ${b.recipient}`;
    case 'revoke_group':
      return `REVOKE ${privs(b.privileges)} ON TABLE ${b.table} FROM \`${b.group}\``;
    case 'grant_group':
      return `GRANT ${privs(b.privileges)} ON TABLE ${b.table} TO \`${b.group}\``;
    case 'remove_table':
      return `ALTER SHARE ${b.share} REMOVE TABLE ${b.alias}`;
    case 'add_table':
      return (
        // Clause order matters: PARTITION must come before AS.
        `ALTER SHARE ${b.share} ADD TABLE ${b.table}` +
        (b.partition ? ` PARTITION (${b.partition.column} = '${b.partition.value}')` : '') +
        ` AS ${b.alias}` +
        (b.history ? ' WITH HISTORY' : ' WITHOUT HISTORY')
      );
  }
}

/** Runs `work` over `items`, `n` at a time. */
async function pool<T>(items: T[], n: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) await work(items[next++]);
    }),
  );
}

/** Per-viewer cache for the routes below (the SQL queries use AppKit's own cache). */
function cached<T>(store: Map<string, { at: number; value: T }>, key: string, ttlS: number): T | undefined {
  const hit = store.get(key);
  return hit && Date.now() - hit.at < ttlS * 1000 ? hit.value : undefined;
}
function remember<T>(store: Map<string, { at: number; value: T }>, key: string, value: T): void {
  if (store.size > 5000) store.clear();
  store.set(key, { at: Date.now(), value });
}

const FqnList = z.object({ tables: z.array(z.string().regex(tableKey)).max(50000) });
const SchemaList = z.object({
  /** Catalogs picked whole: every schema in them. */
  full: z.array(z.string().regex(name)).max(50000).default([]),
  /** Schemas picked in catalogs that are only partly picked. */
  schemas: z.array(z.string().regex(schemaKey)).max(100000).default([]),
  /** Shared tables in the pick: the fallback for catalogs too large to list every grant in time. */
  tables: z.array(z.string().regex(tableKey)).max(50000).default([]),
  nonce: z.string().max(40).optional(),
});
type ColumnInfo = { columns: string[]; partition_columns: string[] } | { error: string };
const columnCache = new Map<string, { at: number; value: ColumnInfo }>();
type GrantRow = {
  table_catalog: string;
  table_schema: string;
  table_name: string;
  table_fqn: string;
  grantee: string;
  privileges: string;
  has_row_filter: boolean;
  has_column_mask: boolean;
};
const grantCache = new Map<string, { at: number; value: GrantRow[] }>();
const inCatalogs = (catalog: string) => CATALOGS.length === 0 || CATALOGS.includes(catalog);
const viewerOf = (req: { header(name: string): string | undefined }) =>
  req.header('x-forwarded-email') ?? req.header('x-forwarded-user') ?? 'local';

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// Past this, a catalog's full grant listing gives way to grants on just its shared tables.
const GRANTS_LIST_TIMEOUT_MS = 90_000;

const GRANTS_SQL = `
WITH g AS (
  SELECT table_catalog, table_schema, table_name, grantee,
         concat_ws(', ', sort_array(collect_set(privilege_type))) AS privileges
  FROM system.information_schema.table_privileges
  WHERE table_catalog = :catalog
    AND (:schemas = '*' OR array_contains(split(:schemas, ','), concat(table_catalog, '.', table_schema)))
    AND startswith(grantee, :prefix)
  GROUP BY ALL
),
rf AS (SELECT DISTINCT table_schema, table_name FROM system.information_schema.row_filters WHERE table_catalog = :catalog),
cm AS (SELECT DISTINCT table_schema, table_name FROM system.information_schema.column_masks WHERE table_catalog = :catalog)
SELECT g.table_catalog, g.table_schema, g.table_name, g.grantee, g.privileges,
       rf.table_name IS NOT NULL AS has_row_filter, cm.table_name IS NOT NULL AS has_column_mask
FROM g
LEFT JOIN rf USING (table_schema, table_name)
LEFT JOIN cm USING (table_schema, table_name)`;

// Share settings (SHOW ALL IN SHARE, one statement per share) are the slowest read, so they are cached
// per viewer, like the SQL queries. The client's nonce is part of the key: Refresh and every fix bypass it.
const CACHE_TTL_S = 900;
const shareItemsCache = new Map<string, { at: number; value: unknown }>();

await createApp({
  plugins: [analytics(), server({ bodyLimit: '4mb' })],
  // Query results are cached per viewer (OBO queries never share a cache across users).
  cache: { enabled: true, ttl: CACHE_TTL_S },
  // Routes must be registered here, before the server starts listening.
  onPluginsReady(appkit) {
    appkit.server.extend((app) => {
      // This deployment's scope, so the client can scope its queries and hide fixes when read-only.
      app.get('/api/config', (_req, res) => {
        res.json({ catalogs: CATALOGS, sharePrefix: PREFIX, readOnly: READ_ONLY });
      });

      // Columns of the shared tables, straight from the Unity Catalog API, 16 tables at a time.
      // information_schema.columns cannot be narrowed to a list of tables, so on a large metastore it scans
      // every table in each catalog (minutes); this reads only the tables the graph shows (about 0.3 s each).
      app.post('/api/table-columns', async (req, res) => {
        const parsed = FqnList.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({ error: `Bad table list: ${parsed.error.issues[0]?.message ?? 'invalid'} at ${parsed.error.issues[0]?.path.join('.') ?? ''}` });
          return;
        }
        const tables = [...new Set(parsed.data.tables)].filter((t) => inCatalogs(t.split('.')[0]));
        const viewer = viewerOf(req);
        const out: Record<string, ColumnInfo> = {};
        const todo = tables.filter((t) => {
          const hit = cached(columnCache, `${viewer}|${t}`, CACHE_TTL_S);
          if (hit) out[t] = hit;
          return !hit;
        });
        try {
          await appkit.asUser(req).run(async () => {
            const client = getExecutionContext().client.toLegacyWorkspaceClient();
            await pool(todo, 16, async (t) => {
              try {
                const info = await client.tables.get({ full_name: t });
                const cols = [...(info.columns ?? [])].sort((p, q) => (p.position ?? 0) - (q.position ?? 0));
                out[t] = {
                  columns: cols.map((c) => c.name ?? ''),
                  partition_columns: cols
                    .filter((c) => c.partition_index !== undefined && c.partition_index !== null)
                    .sort((p, q) => (p.partition_index ?? 0) - (q.partition_index ?? 0))
                    .map((c) => c.name ?? ''),
                };
              } catch (e) {
                out[t] = { error: errorMessage(e) };
              }
              remember(columnCache, `${viewer}|${t}`, out[t]);
            });
          });
          res.json(out);
        } catch (e) {
          res.status(500).json({ error: errorMessage(e) });
        }
      });

      // Grants on tables in the picked schemas, plus row filter / column mask flags. One statement per
      // catalog, 8 at a time: information_schema only narrows well by catalog, so a single statement
      // over many catalogs is far slower than several small ones run in parallel.
      app.post('/api/grants', async (req, res) => {
        const parsed = SchemaList.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({ error: `Bad schema list: ${parsed.error.issues[0]?.message ?? 'invalid'} at ${parsed.error.issues[0]?.path.join('.') ?? ''}` });
          return;
        }
        // An empty schema list for a catalog means the whole catalog.
        const byCatalog = new Map<string, string[]>(parsed.data.full.filter(inCatalogs).map((c) => [c, []]));
        for (const k of new Set(parsed.data.schemas)) {
          const c = k.split('.')[0];
          if (inCatalogs(c)) byCatalog.set(c, [...(byCatalog.get(c) ?? []), k]);
        }
        const viewer = viewerOf(req);
        const nonce = parsed.data.nonce ?? '';
        const rows: GrantRow[] = [];
        const errors: { catalog: string; error: string }[] = [];
        const partial: string[] = [];
        try {
          const warehouseId = await getWarehouseId();
          await appkit.asUser(req).run(async () => {
            const { client } = getExecutionContext();
            await pool([...byCatalog.entries()], 8, async ([catalog, schemas]) => {
              const key = `${viewer}|${nonce}|${PREFIX}|${catalog}|${schemas.sort().join(',') || '*'}`;
              const hit = cached(grantCache, key, CACHE_TTL_S);
              if (hit) {
                rows.push(...hit);
                return;
              }
              const r = await client.statementExecution.executeStatement({
                statement: GRANTS_SQL,
                parameters: [
                  { name: 'catalog', value: catalog, type: 'STRING' },
                  { name: 'schemas', value: schemas.join(',') || '*', type: 'STRING' },
                  { name: 'prefix', value: PREFIX, type: 'STRING' },
                ],
                warehouse_id: warehouseId,
                wait_timeout: '50s',
                on_wait_timeout: 'CONTINUE',
                disposition: 'INLINE',
                format: 'JSON_ARRAY',
              });
              let st = r;
              const started = Date.now();
              while (st.status?.state === 'PENDING' || st.status?.state === 'RUNNING') {
                if (Date.now() - started > GRANTS_LIST_TIMEOUT_MS) break;
                await new Promise((ok) => setTimeout(ok, 1000));
                st = await client.statementExecution.getStatement({ statement_id: r.statement_id ?? '' });
              }
              if (st.status?.state === 'PENDING' || st.status?.state === 'RUNNING') {
                // A catalog this big (thousands of schemas) cannot list every grant in time. Read the grants
                // on its shared tables instead, one permissions call per table, 16 at a time.
                await client.statementExecution.cancelExecution({ statement_id: r.statement_id ?? '' }).catch(() => undefined);
                const legacy = getExecutionContext().client.toLegacyWorkspaceClient();
                const mine = parsed.data.tables.filter((t) => t.split('.')[0] === catalog);
                const got: GrantRow[] = [];
                await pool(mine, 16, async (t) => {
                  try {
                    const p = await legacy.grants.get({ securable_type: 'table', full_name: t });
                    for (const a of p.privilege_assignments ?? []) {
                      if (!(a.principal ?? '').startsWith(PREFIX)) continue;
                      const privs = (a.privileges ?? []).map(String).sort();
                      if (!privs.length) continue;
                      const [c, sc, tn] = t.split('.');
                      got.push({ table_catalog: c, table_schema: sc, table_name: tn, table_fqn: t, grantee: a.principal ?? '', privileges: privs.join(', '), has_row_filter: false, has_column_mask: false });
                    }
                  } catch {
                    // Not allowed to read this table's grants: leave it out.
                  }
                });
                remember(grantCache, key, got);
                rows.push(...got);
                partial.push(catalog);
                return;
              }
              if (st.status?.state !== 'SUCCEEDED') {
                errors.push({ catalog, error: st.status?.error?.message ?? `Statement ${st.status?.state}` });
                return;
              }
              const got: GrantRow[] = (st.result?.data_array ?? []).map((a) => ({
                table_catalog: a[0] ?? '',
                table_schema: a[1] ?? '',
                table_name: a[2] ?? '',
                table_fqn: `${a[0]}.${a[1]}.${a[2]}`,
                grantee: a[3] ?? '',
                privileges: a[4] ?? '',
                has_row_filter: a[5] === 'true',
                has_column_mask: a[6] === 'true',
              }));
              remember(grantCache, key, got);
              rows.push(...got);
            });
          });
          rows.sort((p, q) => p.grantee.localeCompare(q.grantee) || p.table_fqn.localeCompare(q.table_fqn));
          res.json({ rows, errors, partial });
        } catch (e) {
          res.status(500).json({ error: errorMessage(e) });
        }
      });

      // History and change-feed settings per shared object. information_schema reports
      // cdf_enabled = true even when history sharing is DISABLED, so this reads the share itself.
      // Runs as the signed-in user: a viewer without rights on a share gets an error row, not data.
      app.get('/api/share-items', async (req, res) => {
        // Lazy: only the shares the viewer picked (?shares=a,b), each validated against the prefix.
        const shares = [...new Set((typeof req.query.shares === 'string' ? req.query.shares : '').split(',').filter(inScope))].slice(0, 1000);
        const viewer = req.header('x-forwarded-email') ?? req.header('x-forwarded-user') ?? 'local';
        const key = `${viewer}|${typeof req.query.n === 'string' ? req.query.n : ''}|${shares.sort().join(',')}`;
        const hit = shareItemsCache.get(key);
        if (hit && Date.now() - hit.at < CACHE_TTL_S * 1000) {
          res.json(hit.value);
          return;
        }
        try {
          const warehouseId = await getWarehouseId();
          const result = await appkit.asUser(req).run(async () => {
            const { client } = getExecutionContext();
            const items: ShareItem[] = [];
            const errors: { share_name: string; error: string }[] = [];
            // SHOW ALL IN SHARE is one statement per share: run 8 at a time so hundreds of shares stay quick.
            const readShare = async (share: string) => {
              try {
                const r = await client.statementExecution.executeStatement({
                  statement: `SHOW ALL IN SHARE ${quote(share)}`,
                  warehouse_id: warehouseId,
                  wait_timeout: '30s',
                  disposition: 'INLINE',
                  format: 'JSON_ARRAY',
                });
                if (r.status?.state !== 'SUCCEEDED') {
                  errors.push({ share_name: share, error: r.status?.error?.message ?? `Statement ${r.status?.state}` });
                  return;
                }
                const cols = (r.manifest?.schema?.columns ?? []).map((c) => c.name ?? '');
                for (const row of r.result?.data_array ?? []) {
                  const rec: Record<string, string> = {};
                  cols.forEach((c, i) => {
                    rec[c] = row[i] ?? '';
                  });
                  items.push({
                    share_name: share,
                    recipient_sees_as: rec.name ?? '',
                    shared_object: rec.shared_object ?? '',
                    history_sharing: rec.history_sharing ?? '',
                    cdf_shared: rec.cdf_shared ?? '',
                    partitions: rec.partitions ?? '',
                    added_by: rec.added_by ?? '',
                    added_at: rec.added_at ?? '',
                  });
                }
              } catch (e) {
                errors.push({ share_name: share, error: errorMessage(e) });
              }
            };
            let next = 0;
            await Promise.all(
              Array.from({ length: Math.min(8, shares.length) }, async () => {
                while (next < shares.length) await readShare(shares[next++]);
              }),
            );
            items.sort((p, q) => p.share_name.localeCompare(q.share_name) || p.recipient_sees_as.localeCompare(q.recipient_sees_as));
            return { items, errors };
          });
          if (shareItemsCache.size > 500) shareItemsCache.clear();
          shareItemsCache.set(key, { at: Date.now(), value: result });
          res.json(result);
        } catch (e) {
          res.status(500).json({ error: errorMessage(e) });
        }
      });

      // How this app itself is governed: who it runs as, which OBO scopes it holds,
      // which resources it can reach, and who is allowed to open it.
      app.get('/api/app-governance', async (req, res) => {
        const appName = process.env.DATABRICKS_APP_NAME ?? 'customs';
        const viewer = {
          email: req.header('x-forwarded-email') ?? '',
          user: req.header('x-forwarded-user') ?? '',
        };
        const out: Record<string, unknown> = {
          app_name: appName,
          viewer,
          service_principal_client_id: process.env.DATABRICKS_CLIENT_ID ?? '',
          query_identity:
            "Signed-in user (on-behalf-of). Every SQL file is *.obo.sql, so results follow the viewer's Unity Catalog grants.",
        };
        // AppKit's slim client has no Apps service; the legacy SDK client does (same SP credentials).
        const client = getExecutionContext().client.toLegacyWorkspaceClient();
        try {
          const a = await client.apps.get({ name: appName });
          out.service_principal_name = a.service_principal_name ?? '';
          out.service_principal_client_id = a.service_principal_client_id ?? out.service_principal_client_id;
          out.user_api_scopes = a.effective_user_api_scopes ?? a.user_api_scopes ?? [];
          out.resources = (a.resources ?? []).map((r) => ({
            name: r.name,
            type: Object.keys(r).find((k) => !['name', 'description'].includes(k)) ?? 'unknown',
            detail: r.sql_warehouse ? `SQL warehouse ${r.sql_warehouse.id} (${r.sql_warehouse.permission})` : '',
          }));
        } catch (e) {
          out.app_config_error = errorMessage(e);
        }
        try {
          // Read as the viewer (iam.access-control:read scope): app managers see the ACL, others are refused.
          const p = await appkit
            .asUser(req)
            .run(() =>
              getExecutionContext().client.toLegacyWorkspaceClient().apps.getPermissions({ app_name: appName })
            );
          out.permissions = (p.access_control_list ?? []).map((acl) => ({
            principal: acl.user_name ?? acl.group_name ?? acl.service_principal_name ?? '',
            principal_type: acl.user_name ? 'User' : acl.group_name ? 'Group' : 'Service principal',
            levels: (acl.all_permissions ?? []).map((x) => `${x.permission_level}${x.inherited ? ' (inherited)' : ''}`),
          }));
        } catch (e) {
          out.permissions_error = errorMessage(e);
        }
        res.json(out);
      });

      // Facts about a demo table that decide which share fixes are possible: its partition column and values
      // (for "narrow rows") and whether deletion vectors are on (Delta Sharing then requires history).
      // The table is validated against the demo scope and the column name comes from DESCRIBE DETAIL.
      app.get('/api/table-facts', async (req, res) => {
        const parsed = Table.safeParse(req.query.table);
        if (!parsed.success) {
          res.status(400).json({ error: 'Not a table in this app\'s catalogs.' });
          return;
        }
        const table = parsed.data;
        try {
          const warehouseId = await getWarehouseId();
          const out = await appkit.asUser(req).run(async () => {
            const { client } = getExecutionContext();
            const exec = (statement: string) =>
              client.statementExecution.executeStatement({
                statement,
                warehouse_id: warehouseId,
                wait_timeout: '30s',
                disposition: 'INLINE',
                format: 'JSON_ARRAY',
              });
            const detail = await exec(`DESCRIBE DETAIL ${table}`);
            if (detail.status?.state !== 'SUCCEEDED') throw new Error(detail.status?.error?.message ?? 'DESCRIBE DETAIL failed');
            const names = (detail.manifest?.schema?.columns ?? []).map((c) => c.name ?? '');
            const row = detail.result?.data_array?.[0] ?? [];
            const raw = row[names.indexOf('partitionColumns')] ?? '[]';
            const partitionColumns = (JSON.parse(String(raw)) as string[]).filter((c) => ident.test(c));
            const props = JSON.parse(String(row[names.indexOf('properties')] ?? '{}')) as Record<string, string>;
            const deletionVectors = props['delta.enableDeletionVectors'] === 'true';
            if (partitionColumns.length === 0) return { column: null, values: [] as string[], deletionVectors };
            const column = partitionColumns[0];
            const r = await exec(`SELECT DISTINCT \`${column}\` FROM ${table} WHERE \`${column}\` IS NOT NULL ORDER BY 1 LIMIT 50`);
            if (r.status?.state !== 'SUCCEEDED') throw new Error(r.status?.error?.message ?? 'SELECT DISTINCT failed');
            return { column, values: (r.result?.data_array ?? []).map((v) => String(v[0])), deletionVectors };
          });
          res.json(out);
        } catch (e) {
          res.status(403).json({ error: errorMessage(e) });
        }
      });

      app.post('/api/remediate', async (req, res) => {
        if (READ_ONLY) {
          res.status(403).json({ error: 'This deployment is read-only: fixes are turned off.' });
          return;
        }
        const parsed = RemediateBody.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({ error: `Not a recognised remediation, or the object is outside this app's scope (${PREFIX || 'all'} shares).` });
          return;
        }
        const statement = remediationSql(parsed.data);
        try {
          const warehouseId = await getWarehouseId();
          const result = await appkit.asUser(req).run(async () => {
            const { client } = getExecutionContext();
            return client.statementExecution.executeStatement({ statement, warehouse_id: warehouseId, wait_timeout: '30s' });
          });
          if (result.status?.state !== 'SUCCEEDED') {
            res.status(403).json({ error: result.status?.error?.message ?? `Statement ${result.status?.state}`, statement });
            return;
          }
          res.json({ ok: true, statement });
        } catch (e) {
          res.status(403).json({ error: errorMessage(e), statement });
        }
      });
    });
  },
});
