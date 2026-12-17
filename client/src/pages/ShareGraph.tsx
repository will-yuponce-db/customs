import type { ComponentType, PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { sql } from '@databricks/appkit-ui/js';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Switch,
  useAnalyticsQuery,
} from '@databricks/appkit-ui/react';
import { FixButton, RemediationLog } from '../components/Remediation';
import { FilterPopover } from '../components/FilterPopover';
import type { LogEntry } from '../lib/remediation';
import { undoEntry } from '../lib/remediation';
import type { EdgeMeta } from '../lib/actions';
import { edgeActions, nodeActions } from '../lib/actions';
import type { Finding, PostureSettings, Severity } from '../lib/posture';
import { byTarget, evaluate, loadSettings, ruleTitle, saveSettings } from '../lib/posture';
import {
  Building2,
  ChevronDown,
  ChevronRight,
  Newspaper,
  ChevronsDownUp,
  ChevronsUpDown,
  Database,
  Info,
  Layers,
  Loader2,
  RefreshCw,
  Settings,
  Maximize2,
  ZoomIn,
  ZoomOut,
  Funnel,
  KeyRound,
  Share2,
  ShieldCheck,
  Table2,
  TriangleAlert,
  Users,
  VenetianMask,
} from 'lucide-react';
import type { ShareItemsResponse } from '../lib/governance';
import { fmtInt, num, shortShare, useJson } from '../lib/governance';

// Loaded only when the cog is opened.
const PostureSettingsDialog = lazy(() =>
  import('../components/PostureSettings').then((m) => ({ default: m.PostureSettingsDialog }))
);
import { orderLayers } from '../lib/layout';

/* ---------- graph model ---------- */

type Kind = 'schema' | 'group' | 'policy' | 'table' | 'share' | 'recipient';
type EdgeKind = 'contains' | 'shares' | 'grants' | 'group' | 'protects' | 'reads';
type Status = 'good' | 'warn' | null;

type GNode = {
  key: string;
  kind: Kind;
  label: string;
  sub: string;
  detail: string[];
  /** Overrides the kind's icon (e.g. a mask for column masks, a funnel for row filters). */
  icon?: (typeof KIND)[Kind]['icon'];
  inside?: boolean;
  /** Containment for tables and policies (schema is catalog.schema). */
  catalog?: string;
  schema?: string;
  /** Set on collapsed summary nodes: the keys they stand for. */
  members?: string[];
};
/** `meta` says what the edge stands for, so the graph can offer the right remediation actions on it. */
type GEdge = { id: string; from: string; to: string; kind: EdgeKind; label?: string; status?: Status; meta?: EdgeMeta };

const W = 1600;
// Extra vertical room on the table spine for container headers.
const CATALOG_GAP = 150;
const SCHEMA_GAP = 95;
// Policies sit right of the tables (still inside the workspace) so group edges never pass through them.
const LAYER_X: Record<Kind, number> = { schema: 90, group: 260, policy: 930, table: 680, share: 1230, recipient: 1480 };
const ZONE_MARGIN = 12;
/*
 * Trust zones. Boxes are sized from where their members actually are (so a moved node never leaves its
 * box), and every drag is clamped so nodes and boxes stay in their zone: inside the workspace, on the
 * sharing boundary, or outside.
 */
const BAND = { x0: 0, x1: 0 }; // filled below once LAYER_X is known
/** How far a box reaches left/right of a member node, by kind (tables sit left, policies right). */
const BOX_PAD: Partial<Record<Kind, { l: number; r: number }>> = {};
/** Allowed x range for a node of each kind. */
const X_LIMIT: Partial<Record<Kind, [number, number]>> = {};
const clampX = (kind: Kind, x: number) => {
  const lim = X_LIMIT[kind];
  return lim ? Math.min(lim[1], Math.max(lim[0], x)) : x;
};

{
  BAND.x0 = LAYER_X.share - 115;
  BAND.x1 = LAYER_X.share + 115;
  const catL = LAYER_X.table - 150; // catalog box left edge at the home layout
  const catR = LAYER_X.policy + 105; // catalog box right edge at the home layout
  BOX_PAD.table = { l: LAYER_X.table - catL, r: catR - LAYER_X.table };
  BOX_PAD.policy = { l: LAYER_X.policy - catL, r: catR - LAYER_X.policy };
  BOX_PAD.group = { l: 110, r: 110 };
  const insideHi = BAND.x0 - ZONE_MARGIN;
  for (const k of ['table', 'policy', 'group'] as const) {
    const pad = BOX_PAD[k] as { l: number; r: number };
    X_LIMIT[k] = [ZONE_MARGIN + pad.l, insideHi - pad.r];
  }
  X_LIMIT.share = [LAYER_X.share, LAYER_X.share]; // shares stay on the boundary line; they move vertically
  X_LIMIT.recipient = [BAND.x1 + 110, 1600 - 110];
}

const KIND: Record<
  Kind,
  {
    color: string;
    r: number;
    icon: ComponentType<{
      x?: number;
      y?: number;
      width?: number;
      height?: number;
      color?: string;
      strokeWidth?: number;
    }>;
    name: string;
  }
> = {
  schema: { color: '#94a3b8', r: 30, icon: Database, name: 'Catalog / schema' },
  group: { color: '#38bdf8', r: 24, icon: Users, name: 'Internal group' },
  policy: { color: '#34d399', r: 20, icon: ShieldCheck, name: 'Policy function' },
  table: { color: '#818cf8', r: 24, icon: Table2, name: 'Table' },
  share: { color: '#ff5f46', r: 28, icon: Share2, name: 'Share' },
  recipient: { color: '#2dd4bf', r: 26, icon: Building2, name: 'Recipient' },
};
const STATUS_COLOR = { good: '#10b981', warn: '#f59e0b', info: '#38bdf8' };
const EDGE_STYLE: Record<EdgeKind, { dash?: string; width: number; opacity: number }> = {
  contains: { dash: '2 5', width: 1.25, opacity: 0.45 },
  shares: { width: 2, opacity: 0.8 },
  grants: { width: 2, opacity: 0.8 },
  group: { width: 1.75, opacity: 0.75 },
  protects: { dash: '6 4', width: 1.75, opacity: 0.85 },
  reads: { dash: '6 4', width: 1.5, opacity: 0.7 },
};

const nk = (kind: Kind, id: string) => `${kind}:${id}`;
/** How far a node's shape reaches from its center (diamonds reach their corners). */
const extent = (kind: Kind) => (kind === 'policy' ? Math.ceil(KIND.policy.r * 1.42) : KIND[kind].r);
const friendly = (s: string) => shortShare(s).replace(/_/g, ' ');

const scopeOf = (fqn: string) => {
  const [catalog, schema, ...rest] = fqn.split('.');
  return { catalog, schema: `${catalog}.${schema}`, schemaName: schema, name: rest.join('.') };
};

/* ---------- force layout (no dependencies) ---------- */

type P = { x: number; y: number; vx: number; vy: number; pinned: boolean; ox: number; oy: number };

function tick(nodes: GNode[], _edges: GEdge[], pos: Map<string, P>, _H: number, alpha: number) {
  // The crossing-minimized layout decides where nodes live; the simulation only animates them there
  // and keeps nodes in the same column from overlapping (e.g. while one is being dragged).
  const list = nodes.map((n) => ({ n, p: pos.get(n.key) as P }));
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = list[i].p;
      const b = list[j].p;
      const dx = a.x - b.x;
      if (Math.abs(dx) > 140) continue;
      const dy = a.y - b.y || 0.5;
      const overlap = 92 - Math.abs(dy);
      if (overlap <= 0) continue;
      const push = (overlap / 2) * Math.sign(dy) * 0.5;
      a.vy += push;
      b.vy -= push;
    }
  }
  for (const { p } of list) {
    if (p.pinned) {
      p.vx = 0;
      p.vy = 0;
      continue;
    }
    p.vx += (p.ox - p.x) * 0.14 * alpha;
    p.vy += (p.oy - p.y) * 0.14 * alpha;
    p.vx *= 0.6;
    p.vy *= 0.6;
    p.x = Math.min(W - 60, Math.max(60, p.x + p.vx));
    p.y = Math.max(60, p.y + p.vy);
  }
}

/* ---------- component ---------- */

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

/** This deployment's scope, from /api/config (set per bundle target). */
export type AppConfig = { catalogs: string[]; sharePrefix: string; readOnly: boolean };

/** Above this many tables, the graph asks before loading: it stays usable but takes longer to fetch and lay out. */
const LARGE_LOAD = 300;

export function ShareGraph({ nonce, scope, onChanged }: { nonce: string; scope: AppConfig; onChanged: () => void }) {
  // Lazy loading, in three steps, each only as far as the viewer picks:
  // 1. inventory: catalog names and share names (cheap) fill the pickers;
  // 2. schema_inventory: schemas and table counts, only for picked catalogs;
  // 3. the graph queries, only for the picked shares and schemas.
  // Everything starts unpicked, and picks apply after a short pause so ticking several boxes loads once.
  const n = useMemo(() => sql.string(nonce), [nonce]);
  const prefix = useMemo(() => sql.string(scope.sharePrefix), [scope.sharePrefix]);
  const inventory = useAnalyticsQuery(
    'inventory',
    useMemo(() => ({ catalogs: sql.string(scope.catalogs.join(',')), prefix, nonce: n }), [scope.catalogs, prefix, n])
  );
  const [pickShares, setPickShares] = useState<Set<string>>(new Set());
  const [pickCatalogs, setPickCatalogs] = useState<Set<string>>(new Set());
  // Within a picked catalog every schema is on, except those switched off; `onlyIn` limits a catalog to
  // a list of schemas instead (used by "load the schemas these shares use").
  const [offSchemas, setOffSchemas] = useState<Set<string>>(new Set());
  const [onlyIn, setOnlyIn] = useState<Record<string, string[]>>({});
  const [wantCatalogs, setWantCatalogs] = useState('');
  useEffect(() => {
    const t = setTimeout(() => setWantCatalogs([...pickCatalogs].sort().join(',')), 350);
    return () => clearTimeout(t);
  }, [pickCatalogs]);
  const schemaInv = useAnalyticsQuery(
    'schema_inventory',
    useMemo(() => ({ catalogs: sql.string(wantCatalogs), nonce: n }), [wantCatalogs, n]),
    { autoStart: wantCatalogs !== '', maxParametersSize: 2_000_000 }
  );
  const inv = useMemo(() => {
    const rowsIn = inventory.data ?? [];
    const catalogs = rowsIn.filter((r) => r.kind === 'catalog').map((r) => r.catalog_name);
    const shares = rowsIn
      .filter((r) => r.kind === 'share')
      .map((r) => ({
        name: r.share_name,
        n: Number(r.n_tables),
        schemas: r.share_schemas ? r.share_schemas.split(',') : [],
      }));
    const schemas = wantCatalogs
      ? (schemaInv.data ?? []).map((r) => ({
          key: `${r.catalog_name}.${r.schema_name}`,
          catalog: r.catalog_name,
          n: Number(r.n_tables),
        }))
      : [];
    return { catalogs, shares, schemas };
  }, [inventory.data, schemaInv.data, wantCatalogs]);
  const pickSchemas = useMemo(() => {
    const out = new Set<string>();
    for (const x of inv.schemas) {
      if (!pickCatalogs.has(x.catalog) || offSchemas.has(x.key)) continue;
      if (onlyIn[x.catalog] && !onlyIn[x.catalog].includes(x.key)) continue;
      out.add(x.key);
    }
    return out;
  }, [inv.schemas, pickCatalogs, offSchemas, onlyIn]);
  const pickedTables = inv.schemas.filter((x) => pickSchemas.has(x.key)).reduce((k, x) => k + x.n, 0);
  // What to load. Catalogs picked whole go by name (`full`), the rest by schema (`partial`), so even every
  // schema on the metastore stays a short request. `sig` identifies the pick.
  const [want, setWant] = useState({ shares: '', full: '', partial: '', catalogs: '', tables: 0, sig: '' });
  useEffect(() => {
    const schemas = [...pickSchemas].sort();
    const touched = [...new Set(schemas.map((k) => k.split('.')[0]))];
    const whole = new Set(
      touched.filter((c) => inv.schemas.filter((x) => x.catalog === c).every((x) => pickSchemas.has(x.key)))
    );
    const next = {
      shares: [...pickShares].sort().join(','),
      full: [...whole].join(','),
      partial: schemas.filter((k) => !whole.has(k.split('.')[0])).join(','),
      catalogs: touched.join(','),
      tables: pickedTables,
      sig: schemas.join(','),
    };
    const t = setTimeout(() => setWant(next), 450);
    return () => clearTimeout(t);
  }, [pickShares, pickSchemas, pickedTables, inv.schemas]);
  const [gov, setGov] = useState(false);
  const [groups, setGroups] = useState(false);
  // Big picks wait for an explicit "Load anyway".
  const [confirmedBig, setConfirmedBig] = useState('');
  const [dismissedBig, setDismissedBig] = useState('');
  const needsConfirm = want.sig !== '' && want.tables > LARGE_LOAD && confirmedBig !== want.sig;
  const active = want.sig !== '' && !needsConfirm;
  // Big picks carry long name lists; the default 100 KB parameter cap is too small at metastore scale.
  const lazy = { autoStart: active, maxParametersSize: 2_000_000 };
  const shared = useAnalyticsQuery(
    'shared_objects',
    useMemo(
      () => ({
        full: sql.string(want.full),
        schemas: sql.string(want.partial),
        shares: sql.string(want.shares),
        nonce: n,
      }),
      [want, n]
    ),
    lazy
  );
  // Columns of just the shared tables, from the Unity Catalog API (fast at any metastore size). The graph
  // draws as soon as the shared tables arrive; column details fill in when these land.
  const sharedTables = useMemo(
    () => [...new Set((shared.data ?? []).map((o) => o.source_table))].sort(),
    [shared.data]
  );
  const cols = useJson<Record<string, { columns?: string[]; partition_columns?: string[]; error?: string }>>(
    active && sharedTables.length ? '/api/table-columns' : null,
    active && sharedTables.length ? { tables: sharedTables } : undefined
  );
  const objects = useMemo(() => {
    const data = shared.data
      ? shared.data.map((o) => {
          const c = cols.data?.[o.source_table];
          return {
            ...o,
            columns_exposed: (c?.columns ?? []).join(', '),
            n_columns: c?.columns?.length ?? 0,
            partition_columns: (c?.partition_columns ?? []).join(','),
          };
        })
      : null;
    return { data, loading: shared.loading, error: shared.error };
  }, [shared.data, shared.loading, shared.error, cols.data]);
  const access = useAnalyticsQuery(
    'access_matrix',
    useMemo(() => ({ shares: sql.string(want.shares), nonce: n }), [want.shares, n]),
    lazy
  );
  // Grants load only when an overlay shows them; the server splits them per catalog and runs those in parallel.
  const needGrants = active && (groups || gov) && !!shared.data && !shared.loading;
  const grantsState = useJson<{ rows: GrantRow[]; errors: { catalog: string; error: string }[]; partial?: string[] }>(
    needGrants ? '/api/grants' : null,
    needGrants
      ? {
          full: want.full.split(',').filter(Boolean),
          schemas: want.partial.split(',').filter(Boolean),
          tables: sharedTables,
          nonce,
        }
      : undefined
  );
  const grants = useMemo(
    () => ({ data: grantsState.data?.rows ?? null, loading: grantsState.loading, error: grantsState.error }),
    [grantsState]
  );
  const policies = useAnalyticsQuery(
    'policies',
    useMemo(
      () => ({ catalogs: sql.string(want.catalogs), full: sql.string(want.full), schemas: sql.string(want.partial) }),
      [want]
    ),
    lazy
  );
  const itemsState = useJson<ShareItemsResponse>(
    active && want.shares ? `/api/share-items?shares=${encodeURIComponent(want.shares)}&n=${nonce}` : null
  );
  const noShares = active && !want.shares;
  const items = useMemo<ShareItemsResponse | null>(
    () => (noShares ? { items: [], errors: [] } : itemsState.data),
    [noShares, itemsState.data]
  );
  const loading = active && (objects.loading || access.loading || grants.loading || policies.loading);
  const detailsLoading = active && (cols.loading || (!!want.shares && itemsState.loading));
  const error = active
    ? (objects.error ?? access.error ?? grants.error ?? policies.error)
    : (inventory.error ?? (wantCatalogs ? schemaInv.error : null));
  const settling =
    (pickCatalogs.size > 0 && (wantCatalogs !== [...pickCatalogs].sort().join(',') || schemaInv.loading)) ||
    want.sig !== [...pickSchemas].sort().join(',');

  // Posture rules (settable behind the cog; saved in this browser) decide every badge.
  const [posture, setPostureState] = useState<PostureSettings>(() => loadSettings());
  const setPosture = (p: PostureSettings) => {
    setPostureState(p);
    saveSettings(p);
  };
  const [settingsOpen, setSettingsOpen] = useState(false);
  // Findings wait for the share settings (SHOW ALL IN SHARE, a few seconds): history and change-feed
  // rules need them, and a partial picture would show wrong badges and counts.
  const postureReady = items !== null;
  const findings = useMemo(
    () =>
      !postureReady
        ? new Map<string, Finding[]>()
        : byTarget(
            evaluate(
              {
                objects: objects.data ?? [],
                access: access.data ?? [],
                grants: grants.data ?? [],
                policies: (policies.data ?? []).map((p) => ({ table_fqn: p.table_fqn, kind: p.kind })),
                items: items?.items ?? [],
                now: new Date(),
              },
              posture
            )
          ),
    [objects.data, access.data, grants.data, policies.data, items, posture, postureReady]
  );
  const issueCount = [...findings.values()].flat().filter((f) => f.severity !== 'good').length;

  const [clusters, setClusters] = useState(false);
  const [sel, setSelNode] = useState<string | null>(null);
  const [selEdge, setSelEdge] = useState<string | null>(null);
  const setSel = (v: string | null | ((cur: string | null) => string | null)) => {
    setSelEdge(null);
    setSelNode(v);
  };
  const [log, setLog] = useState<LogEntry[]>([]);
  const [actionError, setActionError] = useState<string | null>(null);
  const [hover, setHover] = useState<string | null>(null);

  /* ----- build nodes and edges from live UC metadata ----- */
  // What is not picked is hidden. The data is already limited to the picks, so these mostly keep the
  // drawing in step while a new pick is still loading.
  const hiddenShares = useMemo(
    () => new Set(inv.shares.map((x) => x.name).filter((n) => !pickShares.has(n))),
    [inv, pickShares]
  );
  const hiddenScopes = useMemo(() => {
    const out = new Set<string>();
    for (const x of inv.schemas) if (!pickSchemas.has(x.key)) out.add(`schema:${x.key}`);
    for (const c of inv.catalogs)
      if (!inv.schemas.some((x) => x.catalog === c && pickSchemas.has(x.key))) out.add(`catalog:${c}`);
    return out;
  }, [inv, pickSchemas]);
  // Collapse is automatic for big containers (so thousands of tables stay readable) and user-toggled on top:
  // a toggle flips whatever the default was for that box.
  const [toggled, setToggled] = useState<Set<string>>(new Set());
  const toggleIn = (set: (f: (prev: Set<string>) => Set<string>) => void, key: string) =>
    set((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  // Everything starts collapsed: each catalog is one node, expanding it shows its schemas (still
  // collapsed), expanding a schema shows its tables. The groups box starts collapsed too.
  const defaultCollapsed = useMemo(() => {
    const fqns = [
      ...(objects.data ?? []).map((o) => o.source_table),
      ...(grants.data ?? []).map((g) => g.table_fqn),
      ...(policies.data ?? []).flatMap((p) => [p.table_fqn, p.reads_table].filter(Boolean)),
    ];
    const keys = new Set<string>(['groups']);
    for (const f of fqns) {
      const sc = scopeOf(f);
      keys.add(`catalog:${sc.catalog}`);
      keys.add(`schema:${sc.schema}`);
    }
    return keys;
  }, [objects.data, grants.data, policies.data]);
  const collapsed = useMemo(() => {
    const out = new Set(defaultCollapsed);
    for (const k of toggled) {
      if (out.has(k)) out.delete(k);
      else out.add(k);
    }
    return out;
  }, [defaultCollapsed, toggled]);

  const full = useMemo(() => {
    const obj = objects.data ?? [];
    const acc = access.data ?? [];
    const grt = grants.data ?? [];
    const pol = policies.data ?? [];
    const history = (share: string, alias: string) =>
      items?.items.find((i) => i.share_name === share && i.recipient_sees_as === alias)?.history_sharing ?? '';
    const hidden = (fqn: string) => {
      const sc = scopeOf(fqn);
      return hiddenScopes.has(`catalog:${sc.catalog}`) || hiddenScopes.has(`schema:${sc.schema}`);
    };

    const nodes = new Map<string, GNode>();
    const edges: GEdge[] = [];
    const add = (n: GNode) => {
      if (!nodes.has(n.key)) nodes.set(n.key, n);
    };

    // Tables: shared ones, plus inside-only tables that a group or policy touches.
    const tableNames = new Set<string>(obj.map((o) => o.source_table));
    for (const p of pol) {
      tableNames.add(p.table_fqn);
      if (p.reads_table) tableNames.add(p.reads_table);
    }
    for (const g of grt) tableNames.add(g.table_fqn);
    for (const t of [...tableNames].sort()) {
      if (hidden(t)) continue;
      const sc = scopeOf(t);
      const outs = obj.filter((o) => o.source_table === t);
      const prot = pol.filter((p) => p.table_fqn === t);
      const drives = pol.filter((p) => p.reads_table === t);
      const detail: string[] = [t];
      if (outs.length)
        detail.push(
          `Shared in ${outs.length} share(s); up to ${Math.max(...outs.map((o) => num(o.n_columns)))} columns leave.`
        );
      else detail.push('Not in any share. This table never leaves the workspace.');
      for (const p of prot) detail.push(`${p.kind} ${p.policy} applies on ${p.on_column}.`);
      if (drives.length)
        detail.push(`Entitlement table: ${drives.map((p) => p.policy).join(' and ')} read it for every query.`);
      add({
        key: nk('table', t),
        kind: 'table',
        label: sc.name,
        sub: drives.length ? 'entitlements' : outs.length ? `${outs.length} share(s)` : 'never shared',
        detail,
        inside: outs.length === 0,
        catalog: sc.catalog,
        schema: sc.schema,
      });
    }

    // Shares and the table edges into them.
    const shareNames = [...new Set([...obj.map((o) => o.share_name), ...acc.map((a) => a.share_name)])]
      .sort()
      .filter((sh) => !hiddenShares.has(sh));
    for (const s of shareNames) {
      const tables = obj.filter((o) => o.share_name === s);
      const hist = tables.map((t) => history(s, t.recipient_sees_as));
      const snapshot = hist.length > 0 && hist.every((h) => h === 'DISABLED');
      const detail = [
        `${tables.length} table(s): ${tables.map((t) => t.recipient_sees_as).join(', ')}.`,
        snapshot
          ? 'Snapshot only: recipients cannot time-travel.'
          : 'Shared with history: recipients can read past versions.',
      ];
      const scoped = tables.find((t) => t.row_scope !== 'All rows');
      const scope = scoped ? `${scoped.row_scope.replace(/^Only [A-Za-z0-9_]+ = /, '')} only, ` : '';
      add({
        key: nk('share', s),
        kind: 'share',
        label: shortShare(s),
        sub: `${scope}${tables.length} table(s)`,
        detail,
      });
      for (const t of tables) {
        const isScoped = t.row_scope !== 'All rows';
        const item = items?.items.find((i) => i.share_name === s && i.recipient_sees_as === t.recipient_sees_as);
        let partition: { column: string; value: string } | null = null;
        let restorable = !!item;
        if (item?.partitions) {
          try {
            const vals = (
              JSON.parse(item.partitions) as { partitions: { values: { name: string; value: string }[] }[] }
            ).partitions;
            if (vals.length === 1 && vals[0].values.length === 1)
              partition = { column: vals[0].values[0].name, value: vals[0].values[0].value };
            else restorable = false;
          } catch {
            restorable = false;
          }
        }
        edges.push({
          id: `s-${s}-${t.recipient_sees_as}`,
          from: nk('table', t.source_table),
          to: nk('share', s),
          kind: 'shares',
          meta: {
            t: 'share_table',
            share: s,
            table: t.source_table,
            alias: t.recipient_sees_as,
            history: item?.history_sharing === 'ENABLED',
            partition,
            partitionColumns: (t.partition_columns ?? '').split(',').filter(Boolean),
            restorable,
          },
          label: `${isScoped ? t.row_scope.replace(/^Only [A-Za-z0-9_]+ = /, '') + ' only' : 'all rows'}, ${t.n_columns} cols`,
        });
      }
    }

    // Recipients and their grants.
    for (const a of acc) {
      if (hiddenShares.has(a.share_name)) continue;
      const token = a.auth_method.includes('token');
      add({
        key: nk('recipient', a.recipient_name),
        kind: 'recipient',
        label: shortShare(a.recipient_name),
        sub: token ? 'bearer token' : a.auth_method.replace(/^Open sharing, /, ''),
        detail: [`${a.auth_method}.`, a.credential ? `${a.credential}.` : '', a.recipient_note].filter(Boolean),
      });
      edges.push({
        id: `g-${a.share_name}-${a.recipient_name}`,
        from: nk('share', a.share_name),
        to: nk('recipient', a.recipient_name),
        kind: 'grants',
        label: a.privilege_type,
        meta: { t: 'recipient', share: a.share_name, recipient: a.recipient_name },
      });
    }

    // Governance overlay: policy functions, what they protect, and the entitlement table they read.
    if (gov) {
      for (const p of pol) {
        if (hidden(p.policy_fqn)) continue;
        const sc = scopeOf(p.policy_fqn);
        add({
          key: nk('policy', p.policy_fqn),
          kind: 'policy',
          label: p.policy,
          sub: p.kind === 'Row filter' ? `filters ${p.on_column}` : `masks ${p.on_column}`,
          icon: p.kind === 'Row filter' ? Funnel : VenetianMask,
          detail: [
            `${p.kind} on ${p.table_fqn}.${p.on_column}.`,
            p.reads_table ? `Decides per user by reading ${p.reads_table}, at query time.` : '',
          ].filter(Boolean),
          catalog: sc.catalog,
          schema: sc.schema,
        });
        edges.push({
          id: `p-${p.policy_fqn}`,
          from: nk('policy', p.policy_fqn),
          to: nk('table', p.table_fqn),
          kind: 'protects',
          label: p.kind === 'Row filter' ? `filters ${p.on_column}` : `masks ${p.on_column}`,
        });
        if (p.reads_table)
          edges.push({
            id: `r-${p.policy_fqn}`,
            from: nk('table', p.reads_table),
            to: nk('policy', p.policy_fqn),
            kind: 'reads',
            label: 'reads',
          });
      }
    }

    // Groups overlay: internal UC groups and their table grants.
    if (groups) {
      for (const g of grt) {
        const mine = grt.filter((x) => x.grantee === g.grantee);
        add({
          key: nk('group', g.grantee),
          kind: 'group',
          label: friendly(g.grantee),
          sub: 'UC group',
          detail: mine.map((x) => `${x.privileges} on ${x.table_fqn}.`),
        });
        const privileges = g.privileges.split(', ').filter((x) => x === 'SELECT' || x === 'MODIFY');
        edges.push({
          id: `u-${g.grantee}-${g.table_fqn}`,
          // Arrows point at the consumer: data flows from the table to the group that reads it.
          from: nk('table', g.table_fqn),
          to: nk('group', g.grantee),
          kind: 'group',
          label: g.privileges,
          meta: privileges.length
            ? { t: 'group', table: g.table_fqn, tableName: g.table_name, group: g.grantee, privileges }
            : undefined,
        });
      }
    }

    // Inside-only tables appear once an overlay gives them a reason to (a policy or a group grant).
    const nodeList = [...nodes.values()].filter((n) => !n.inside || gov || groups);
    const keep = new Set(nodeList.map((n) => n.key));
    return collapseGraph(
      nodeList,
      edges.filter((e) => keep.has(e.from) && keep.has(e.to)),
      collapsed,
      (key: string) => acc.find((a) => nk('recipient', a.recipient_name) === key)?.auth_method ?? ''
    );
  }, [
    objects.data,
    access.data,
    grants.data,
    policies.data,
    items,
    gov,
    groups,
    hiddenShares,
    hiddenScopes,
    collapsed,
  ]);

  // Every catalog and schema that can be loaded, for the pickers (from the inventory, not the loaded data).
  const allScopes = useMemo(() => {
    const by = new Map<string, { key: string; n: number }[]>(inv.catalogs.map((c) => [c, []]));
    for (const x of inv.schemas) by.set(x.catalog, [...(by.get(x.catalog) ?? []), { key: x.key, n: x.n }]);
    return [...by.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([catalog, schemas]) => ({ catalog, schemas: schemas.sort((p, q) => p.key.localeCompare(q.key)) }));
  }, [inv]);

  // Focus mode: keep only the through line of one node, and lay that out on its own.
  const [isolate, setIsolate] = useState<string | null>(null);
  // Any change to the graph's shape (expand/collapse, overlays, a new pick) clears the selection and
  // focus, so the detail panel never describes something that moved or disappeared.
  const shapeKey = `${[...toggled].sort().join(',')}|${want.sig}|${want.shares}|${gov}|${groups}|${clusters}`;
  const [prevShape, setPrevShape] = useState(shapeKey);
  if (shapeKey !== prevShape) {
    setPrevShape(shapeKey);
    setSelNode(null);
    setSelEdge(null);
    setIsolate(null);
  }
  const graph = useMemo(() => {
    if (!isolate || !full.nodes.some((n) => n.key === isolate)) return full;
    const keep = pathOf(isolate, full.edges);
    return {
      ...full,
      nodes: full.nodes.filter((n) => keep.has(n.key)),
      edges: full.edges.filter((e) => keep.has(e.from) && keep.has(e.to)),
    };
  }, [full, isolate]);

  const drawing = !error && active && !(loading && !objects.data) && graph.nodes.length > 0;

  /* ----- live simulation ----- */
  const nCatalogs = new Set(graph.nodes.map((n) => n.catalog).filter(Boolean)).size;
  const nSchemas = new Set(graph.nodes.map((n) => n.schema).filter(Boolean)).size;
  const H = Math.max(
    640,
    Math.max(...Object.keys(LAYER_X).map((k) => graph.nodes.filter((n) => n.kind === k).length)) * 178 +
      250 +
      Math.max(0, nCatalogs - 1) * CATALOG_GAP +
      Math.max(0, nSchemas - nCatalogs) * SCHEMA_GAP
  );
  const pos = useRef(new Map<string, P>());
  const alpha = useRef(1);
  const raf = useRef<number | null>(null);
  const [snap, setSnap] = useState<Map<string, { x: number; y: number }>>(new Map());

  const run = useCallback(
    (boost: number) => {
      alpha.current = Math.max(alpha.current, boost);
      if (raf.current !== null) return;
      const step = () => {
        for (let i = 0; i < 3; i++) tick(graph.nodes, graph.edges, pos.current, H, alpha.current);
        alpha.current *= 0.965;
        setSnap(new Map([...pos.current].map(([k, p]) => [k, { x: p.x, y: p.y }])));
        if (alpha.current <= 0.02) {
          for (const p of pos.current.values()) {
            if (p.pinned) continue;
            p.x = p.ox;
            p.y = p.oy;
          }
          setSnap(new Map([...pos.current].map(([k, p]) => [k, { x: p.x, y: p.y }])));
          // Re-fit once the layout has settled, unless the viewer has zoomed or panned.
          if (!userMoved.current) requestAnimationFrame(() => requestAnimationFrame(() => fitRef.current()));
        }
        raf.current = alpha.current > 0.02 ? requestAnimationFrame(step) : null;
      };
      raf.current = requestAnimationFrame(step);
    },
    [graph, H]
  );

  useEffect(() => {
    // Seed new nodes beside a neighbor (or in their layer) so overlays grow out of the graph.
    const byKind = new Map<Kind, number>();
    const firstLoad = pos.current.size === 0;
    const layerCount = (kind: Kind) => graph.nodes.filter((x) => x.kind === kind).length;
    for (const n of graph.nodes) {
      if (pos.current.has(n.key)) continue;
      const nb = graph.edges.find((e) => e.to === n.key || e.from === n.key);
      const other = !firstLoad && nb ? pos.current.get(nb.to === n.key ? nb.from : nb.to) : undefined;
      const i = byKind.get(n.kind) ?? 0;
      byKind.set(n.kind, i + 1);
      pos.current.set(n.key, {
        x: other ? (other.x + LAYER_X[n.kind]) / 2 : LAYER_X[n.kind],
        y: other ? other.y + 30 * (i % 2 ? 1 : -1) : ((i + 1) * H) / (layerCount(n.kind) + 1),
        vx: 0,
        vy: 0,
        pinned: false,
        ox: LAYER_X[n.kind],
        oy: H / 2,
      });
    }
    for (const k of [...pos.current.keys()]) if (!graph.nodes.some((n) => n.key === k)) pos.current.delete(k);
    // Pick the vertical order inside every column that minimizes edge crossings (exact search; columns
    // are small), keeping each recipient auth cluster contiguous when clusters are on. Each node gets a
    // home slot the simulation pulls it toward; dragging still overrides it.
    const order = graph.nodes.map((n, i) => ({ key: n.key, i }));
    const homes = orderLayers(
      graph.nodes
        .filter((n) => n.kind !== 'schema')
        .map((n) => ({
          key: n.key,
          x: LAYER_X[n.kind],
          // Containment keeps each catalog, schema and auth cluster contiguous in its column.
          block:
            (n.kind === 'table' || n.kind === 'policy') && n.catalog
              ? [n.catalog, ...(n.schema ? [n.schema] : [])]
              : clusters && n.kind === 'recipient'
                ? [graph.authOf(n.key)]
                : undefined,
        })),
      graph.edges.filter((e) => e.kind !== 'contains'),
      {
        top: 175,
        minGap: 172,
        spineX: LAYER_X.table,
        blockGap: (level) => (level === 0 ? CATALOG_GAP : SCHEMA_GAP),
        bottom: H - 50,
        initial: (key) =>
          firstLoad ? (order.find((o) => o.key === key)?.i ?? 0) : (pos.current.get(key)?.oy ?? H / 2),
      }
    );
    for (const [key, y] of homes) {
      const p = pos.current.get(key);
      if (!p) continue;
      p.oy = y;
      p.ox = LAYER_X[graph.nodes.find((n) => n.key === key)?.kind ?? 'table'];
      if (firstLoad) p.y = y;
    }
    if (raf.current !== null) {
      cancelAnimationFrame(raf.current);
      raf.current = null;
    }
    run(1);
    return () => {
      if (raf.current !== null) cancelAnimationFrame(raf.current);
      raf.current = null;
    };
  }, [graph, run, H, clusters]);

  /* ----- pan and zoom ----- */
  // The scene (W x H graph units) sits inside a fixed-height viewport and is moved with a transform:
  // wheel zooms around the cursor, dragging the background pans, and the view auto-fits until the user
  // takes over.
  const svgRef = useRef<SVGSVGElement | null>(null);
  const sceneRef = useRef<SVGGElement | null>(null);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [view, setView] = useState({ x: 0, y: 0, k: 1 });
  const userMoved = useRef(false);
  const fitRef = useRef<() => void>(() => undefined);
  // Fit to what is drawn, not the whole scene: a few collapsed catalogs fill the pane instead of
  // sitting small in a mostly empty canvas. Margins leave room for boxes, labels and badges; zoom is
  // capped so a tiny graph is not blown up.
  const fitView = useCallback(() => {
    if (!size.w || !size.h) return;
    // Measure what is actually drawn (every label, badge and box) in scene units, so nothing is clipped.
    // Full-scene backdrops (the dot grid, the boundary band) are skipped, or the fit would always be the scene.
    let x0 = Infinity,
      x1 = -Infinity,
      y0 = Infinity,
      y1 = -Infinity;
    const scene = sceneRef.current;
    const inv = scene?.getScreenCTM()?.inverse();
    if (scene && inv) {
      const pt = (svgRef.current ?? scene.ownerSVGElement)?.createSVGPoint();
      for (const el of scene.querySelectorAll<SVGGraphicsElement>('text, rect')) {
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height || !pt) continue;
        if (el.tagName === 'rect') {
          const bb = el.getBBox();
          if (bb.width >= W * 0.9 || bb.height >= H * 0.8) continue;
        }
        for (const [cx, cy] of [
          [r.left, r.top],
          [r.right, r.bottom],
        ]) {
          pt.x = cx;
          pt.y = cy;
          const p = pt.matrixTransform(inv);
          x0 = Math.min(x0, p.x);
          x1 = Math.max(x1, p.x);
          y0 = Math.min(y0, p.y);
          y1 = Math.max(y1, p.y);
        }
      }
    }
    if (!Number.isFinite(x0)) {
      x0 = 0;
      x1 = W;
      y0 = 0;
      y1 = H;
    }
    const pad = 24;
    x0 -= pad;
    y0 -= pad;
    x1 += pad;
    y1 += pad;
    const k = Math.min(size.w / (x1 - x0), size.h / (y1 - y0), 1.15);
    setView({ k, x: (size.w - (x1 - x0) * k) / 2 - x0 * k, y: (size.h - (y1 - y0) * k) / 2 - y0 * k });
  }, [size, H]);
  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setSize({ w: e.contentRect.width, h: e.contentRect.height }));
    ro.observe(el);
    return () => ro.disconnect();
  }, [loading, active]);
  useEffect(() => {
    fitRef.current = fitView;
    if (!userMoved.current) fitView();
  }, [fitView, graph]);
  const zoomAt = useCallback((factor: number, cx: number, cy: number) => {
    userMoved.current = true;
    setView((v) => {
      const k = Math.min(3, Math.max(0.15, v.k * factor));
      const f = k / v.k;
      return { k, x: cx - (cx - v.x) * f, y: cy - (cy - v.y) * f };
    });
  }, []);
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = svg.getBoundingClientRect();
      zoomAt(Math.exp(-e.deltaY * 0.0015), e.clientX - r.left, e.clientY - r.top);
    };
    svg.addEventListener('wheel', onWheel, { passive: false });
    return () => svg.removeEventListener('wheel', onWheel);
  }, [zoomAt, loading]);
  const startPan = (e: ReactPointerEvent) => {
    if (e.button !== 0) return;
    const start = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y };
    let moved = false;
    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - start.x;
      const dy = ev.clientY - start.y;
      if (!moved && Math.hypot(dx, dy) < 3) return;
      moved = true;
      userMoved.current = true;
      setView((v) => ({ ...v, x: start.vx + dx, y: start.vy + dy }));
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  /* ----- dragging a whole box (catalog, schema, groups) ----- */
  // Moves every node inside the box by the same amount; a plain click on the header still toggles it.
  const boxDragMoved = useRef(false);
  const startBoxDrag = (keys: string[]) => (e: ReactPointerEvent) => {
    if (e.button !== 0) return;
    e.stopPropagation(); // dragging a box is not a pan
    boxDragMoved.current = false;
    const start = { x: e.clientX, y: e.clientY };
    const k = view.k;
    const kindOf = new Map(graph.nodes.map((n) => [n.key, n.kind]));
    const base = keys.flatMap((key) => {
      const p = pos.current.get(key);
      return p ? [{ key, x: p.x, y: p.y, kind: kindOf.get(key) ?? ('table' as Kind) }] : [];
    });
    // The whole box can only slide as far as its most constrained member allows.
    let dxLo = -Infinity;
    let dxHi = Infinity;
    for (const b of base) {
      const lim = X_LIMIT[b.kind];
      if (!lim) continue;
      dxLo = Math.max(dxLo, lim[0] - b.x);
      dxHi = Math.min(dxHi, lim[1] - b.x);
    }
    const move = (ev: PointerEvent) => {
      const sx = ev.clientX - start.x;
      const sy = ev.clientY - start.y;
      if (!boxDragMoved.current && Math.hypot(sx, sy) < 4) return;
      boxDragMoved.current = true;
      for (const b of base) {
        const p = pos.current.get(b.key);
        if (!p) continue;
        p.x = b.x + Math.min(dxHi, Math.max(dxLo, sx / k));
        p.y = b.y + sy / k;
        p.ox = p.x;
        p.oy = p.y;
        p.pinned = true;
      }
      run(0.3);
    };
    const up = () => {
      for (const b of base) {
        const p = pos.current.get(b.key);
        if (p) p.pinned = false;
      }
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };
  /** Header click toggles collapse, unless the pointer just dragged the box. */
  const toggleUnlessDragged = (key: string) => () => {
    if (boxDragMoved.current) {
      boxDragMoved.current = false;
      return;
    }
    toggleIn(setToggled, key);
  };

  /* ----- dragging nodes ----- */
  const drag = useRef<{ key: string; moved: boolean; sx: number; sy: number } | null>(null);
  const toSvg = (e: ReactPointerEvent) => {
    const m = sceneRef.current?.getScreenCTM();
    if (!m) return { x: 0, y: 0 };
    const pt = new DOMPoint(e.clientX, e.clientY).matrixTransform(m.inverse());
    return { x: pt.x, y: pt.y };
  };
  const onDown = (key: string) => (e: ReactPointerEvent) => {
    e.stopPropagation(); // a node drag is not a pan
    (e.target as Element).setPointerCapture(e.pointerId);
    const { x, y } = toSvg(e);
    drag.current = { key, moved: false, sx: x, sy: y };
  };
  const onMove = (e: ReactPointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const { x, y } = toSvg(e);
    if (!d.moved && Math.hypot(x - d.sx, y - d.sy) < 4) return;
    d.moved = true;
    const p = pos.current.get(d.key);
    if (!p) return;
    p.x = clampX(graph.nodes.find((n) => n.key === d.key)?.kind ?? 'table', x);
    p.y = y;
    p.pinned = true;
    run(0.35);
  };
  const onUp = () => {
    const d = drag.current;
    drag.current = null;
    if (!d) return;
    const p = pos.current.get(d.key);
    if (p) {
      p.pinned = false;
      if (d.moved) {
        p.ox = p.x;
        p.oy = p.y;
      }
    }
    if (!d.moved) setSel((s) => (s === d.key ? null : d.key));
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsolate(null);
        setSelEdge(null);
        setSelNode(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  /* ----- path highlighting ----- */
  const edgeSel = selEdge ? (graph.edges.find((e) => e.id === selEdge) ?? null) : null;
  const focus = edgeSel ? null : (sel ?? hover);
  const lit = useMemo(() => {
    if (edgeSel) return new Set([edgeSel.from, edgeSel.to]);
    if (!focus) return new Set<string>();
    return pathOf(focus, graph.edges);
  }, [focus, graph.edges, edgeSel]);
  const anyFocus = focus !== null || edgeSel !== null;
  const edgeLit = (e: GEdge) =>
    edgeSel
      ? e.id === edgeSel.id
      : e.kind === 'contains'
        ? (focus?.startsWith('schema:') ?? false)
        : lit.has(e.from) && lit.has(e.to);

  /* ----- clusters ----- */
  // Recomputed every render (each animation frame) so the hulls follow the nodes.
  const clusterBoxes = (() => {
    if (!clusters) return [];
    const by = new Map<string, { x: number; y: number }[]>();
    for (const n of graph.nodes) {
      if (n.kind !== 'recipient') continue;
      const p = snap.get(n.key);
      const a = graph.authOf(n.key);
      if (p) by.set(a, [...(by.get(a) ?? []), p]);
    }
    return [...by.entries()].map(([auth, ps]) => {
      const pad = 96;
      const x0 = Math.min(...ps.map((p) => p.x)) - pad;
      const x1 = Math.max(...ps.map((p) => p.x)) + pad;
      const y0 = Math.min(...ps.map((p) => p.y)) - 62;
      const y1 = Math.max(...ps.map((p) => p.y)) + 104;
      return {
        auth: `${auth.replace(/^Open sharing, /, '')} (${ps.length})`,
        token: auth.includes('token'),
        x: x0,
        y: y0,
        w: x1 - x0,
        h: y1 - y0,
      };
    });
  })();

  const allShares = useMemo(() => inv.shares.map((x) => x.name).sort(), [inv]);
  const toggleShare = (sh: string) => toggleIn(setPickShares, sh);
  const toggleCatalog = (catalog: string) => {
    const on = pickCatalogs.has(catalog);
    toggleIn(setPickCatalogs, catalog);
    if (on) {
      setOffSchemas((prev) => new Set([...prev].filter((k) => !k.startsWith(`${catalog}.`))));
      setOnlyIn(({ [catalog]: _drop, ...rest }) => rest);
    }
  };
  const toggleSchema = (catalog: string, key: string) => {
    const only = onlyIn[catalog];
    if (only)
      setOnlyIn((prev) => ({
        ...prev,
        [catalog]: only.includes(key) ? only.filter((k) => k !== key) : [...only, key],
      }));
    else toggleIn(setOffSchemas, key);
  };
  const loadEverything = () => {
    setPickShares(new Set(allShares));
    setPickCatalogs(new Set(inv.catalogs));
    setOffSchemas(new Set());
    setOnlyIn({});
  };
  // Picking shares alone draws nothing; this picks the schemas those shares draw from.
  const pickSourcesOfShares = () => {
    const keys = inv.shares.filter((x) => pickShares.has(x.name)).flatMap((x) => x.schemas);
    const byCat: Record<string, string[]> = {};
    for (const k of keys) {
      const c = k.split('.')[0];
      if (inv.catalogs.includes(c)) byCat[c] = [...new Set([...(byCat[c] ?? []), k])];
    }
    setPickCatalogs((prev) => new Set([...prev, ...Object.keys(byCat)]));
    setOnlyIn((prev) => {
      const next = { ...prev };
      for (const [c, ks] of Object.entries(byCat))
        if (!pickCatalogs.has(c) || next[c]) next[c] = [...new Set([...(next[c] ?? []), ...ks])];
      return next;
    });
  };
  const fmtTables = (n: number) => `${fmtInt(n)} table${n === 1 ? '' : 's'}`;

  const focused = focus ? graph.nodes.find((n) => n.key === focus) : null;
  const hasZone = {
    inside: graph.nodes.some((n) => n.kind === 'table' || n.kind === 'policy' || n.kind === 'group'),
    boundary: graph.nodes.some((n) => n.kind === 'share'),
    outside: graph.nodes.some((n) => n.kind === 'recipient'),
  };
  const RANK: Record<Severity, number> = { warn: 0, info: 1, good: 2 };
  /** A node's findings; collapsed summary nodes roll up their members'. */
  const findingsOf = (n: GNode): Finding[] =>
    n.members
      ? n.members.flatMap((k) => findings.get(k) ?? []).sort((a, b) => RANK[a.severity] - RANK[b.severity])
      : (findings.get(n.key) ?? []);
  const focusedFindings = focused ? findingsOf(focused) : [];
  // Read-only deployments offer no fixes at all.
  const actions = scope.readOnly ? [] : edgeSel ? edgeActions(edgeSel.meta) : sel ? nodeActions(sel, graph.edges) : [];
  const applied = (entries: LogEntry[], err: string | null) => {
    setActionError(err);
    if (entries.length) {
      setLog((cur) => [...entries, ...cur]);
      setSel(null);
      onChanged();
    }
  };

  const toggles = [
    { label: 'Governance', hint: 'policies, row scope, auth risk', on: gov, set: setGov },
    { label: 'Groups', hint: 'internal UC groups and grants', on: groups, set: setGroups },
    { label: 'Recipient clusters', hint: 'grouped by authentication', on: clusters, set: setClusters },
  ];

  return (
    <div className="space-y-4">
      <div className="flex flex-nowrap items-center gap-x-6 rounded-lg border bg-card px-4 py-3">
        {toggles.map((t) => (
          <label key={t.label} className="flex items-center gap-3 cursor-pointer select-none">
            <Switch checked={t.on} onCheckedChange={(v: boolean) => t.set(v)} aria-label={`${t.label} overlay`} />
            <span className="leading-tight">
              <span className="block text-sm font-medium text-foreground">{t.label}</span>
              <span className="hidden xl:block text-xs text-muted-foreground">{t.hint}</span>
            </span>
          </label>
        ))}
        <div className="ml-auto flex flex-nowrap items-center gap-2">
          <Button
            variant="ghost"
            size="sm"
            disabled={!drawing}
            onClick={() => {
              setToggled(new Set(defaultCollapsed));
              setSel(null);
              setIsolate(null);
            }}
            aria-label="Expand all catalogs, schemas and groups"
            title="Expand all"
          >
            <ChevronsUpDown className="h-4 w-4 lg:mr-1" />
            <span className="hidden lg:inline">Expand all</span>
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={!drawing}
            onClick={() => {
              setToggled(new Set(['shares']));
              setSel(null);
              setIsolate(null);
            }}
            aria-label="Collapse everything"
            title="Collapse all"
          >
            <ChevronsDownUp className="h-4 w-4 lg:mr-1" />
            <span className="hidden lg:inline">Collapse all</span>
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={onChanged}
            disabled={loading}
            aria-label="Refresh: reload from Unity Catalog, skipping the cache"
            title="Results are cached for 15 minutes. Refresh reloads them now."
          >
            <RefreshCw className={`h-4 w-4 lg:mr-1 ${loading ? 'animate-spin' : ''}`} />
            <span className="hidden lg:inline">Refresh</span>
          </Button>
          <Button variant="outline" size="sm" onClick={() => setSettingsOpen(true)} aria-label="Posture rule settings">
            <Settings className="h-4 w-4 mr-1" /> Rules
            {!active ? null : !postureReady ? (
              <span className="ml-1.5 text-[11px] text-muted-foreground" aria-label="Evaluating rules">
                ...
              </span>
            ) : (
              issueCount > 0 && (
                <span
                  className="ml-1.5 rounded-full px-1.5 text-[11px] font-semibold"
                  style={{ background: `${STATUS_COLOR.warn}26`, color: STATUS_COLOR.warn }}
                >
                  {issueCount}
                </span>
              )
            )}
          </Button>
        </div>
      </div>

      {/* Big picks warn first; Cancel leaves the pick in place with a Load anyway button in the pane. */}
      <AlertDialog
        open={needsConfirm && dismissedBig !== want.sig}
        onOpenChange={(o: boolean) => !o && setDismissedBig(want.sig)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Load {fmtTables(want.tables)}?</AlertDialogTitle>
            <AlertDialogDescription>
              This pick covers {fmtInt(want.catalogs ? want.catalogs.split(',').length : 0)} catalog(s) and{' '}
              {fmtTables(want.tables)}. Customs fetches what is shared from them, their recipients, and (with Groups or
              Governance on) their grants. A pick this big can take a few minutes the first time; after that it comes
              from the cache for 15 minutes. Everything starts collapsed.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Not now</AlertDialogCancel>
            <AlertDialogAction onClick={() => setConfirmedBig(want.sig)}>Load anyway</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {settingsOpen && (
        <Suspense fallback={null}>
          <PostureSettingsDialog
            open={settingsOpen}
            onOpenChange={setSettingsOpen}
            settings={posture}
            onChange={setPosture}
          />
        </Suspense>
      )}

      {/* Show/hide filters: compact buttons that open a checklist, so this row never wraps or scrolls. */}
      <div className="flex items-center gap-2">
        <FilterPopover
          label="Delta Shares"
          icon={Share2}
          shown={pickShares.size}
          total={allShares.length}
          items={inv.shares.map((x) => ({
            key: x.name,
            label: shortShare(x.name),
            hint: fmtTables(x.n),
            depth: 0 as const,
            checked: pickShares.has(x.name),
            onToggle: () => toggleShare(x.name),
          }))}
          onAllOn={() => setPickShares(new Set(allShares))}
          onAllOff={() => setPickShares(new Set())}
        />
        <FilterPopover
          label="Catalogs & schemas"
          icon={Newspaper}
          shown={pickCatalogs.size}
          total={inv.catalogs.length}
          note={pickCatalogs.size > 0 && schemaInv.loading ? 'Loading schemas...' : undefined}
          items={allScopes.flatMap(({ catalog, schemas }) => {
            const picked = pickCatalogs.has(catalog);
            const on = schemas.filter((x) => pickSchemas.has(x.key)).length;
            return [
              {
                key: `catalog:${catalog}`,
                label: catalog,
                hint: picked && schemas.length ? fmtTables(schemas.reduce((k, x) => k + x.n, 0)) : undefined,
                depth: 0 as const,
                icon: Newspaper,
                checked: !picked
                  ? false
                  : schemas.length === 0 || on === schemas.length
                    ? true
                    : on > 0
                      ? ('indeterminate' as const)
                      : false,
                onToggle: () => toggleCatalog(catalog),
              },
              // A catalog's schemas only show (and load) once the catalog is picked.
              ...(picked
                ? schemas.map((x) => ({
                    key: `schema:${x.key}`,
                    label: x.key.split('.').slice(1).join('.'),
                    hint: fmtTables(x.n),
                    depth: 1 as const,
                    icon: Database,
                    checked: pickSchemas.has(x.key),
                    onToggle: () => toggleSchema(catalog, x.key),
                  }))
                : []),
            ];
          })}
          onAllOn={() => setPickCatalogs(new Set(inv.catalogs))}
          onAllOff={() => {
            setPickCatalogs(new Set());
            setOffSchemas(new Set());
            setOnlyIn({});
          }}
        />
        {pickedTables > LARGE_LOAD && (
          <span
            className="flex items-center gap-1.5 rounded-md border border-amber-500/50 bg-amber-500/10 px-2.5 py-1 text-xs text-foreground"
            role="status"
          >
            <TriangleAlert className="h-3.5 w-3.5 text-amber-500" />
            Loading {fmtTables(pickedTables)}: this can take a while. Fewer schemas load faster.
          </span>
        )}
        {!settling && !loading && detailsLoading && (
          <span className="flex items-center gap-1.5 text-xs text-muted-foreground" role="status">
            <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading columns and share settings...
          </span>
        )}
        {(settling || (active && loading)) && (
          <span className="flex items-center gap-1.5 text-xs text-muted-foreground" role="status">
            <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading...
          </span>
        )}
        {(grantsState.data?.partial?.length ?? 0) > 0 && (
          <span
            className="flex items-center gap-1.5 rounded-md border border-sky-500/50 bg-sky-500/10 px-2.5 py-1 text-xs text-foreground"
            role="status"
            title={grantsState.data?.partial?.join(', ')}
          >
            <Info className="h-3.5 w-3.5 text-sky-500" />
            {grantsState.data?.partial?.length} catalog(s) too large to list every grant: showing grants on their shared
            tables.
          </span>
        )}
        {(grantsState.data?.errors.length ?? 0) > 0 && (
          <span
            className="flex items-center gap-1.5 rounded-md border border-amber-500/50 bg-amber-500/10 px-2.5 py-1 text-xs text-foreground"
            role="status"
            title={grantsState.data?.errors.map((e) => `${e.catalog}: ${e.error}`).join('\n')}
          >
            <TriangleAlert className="h-3.5 w-3.5 text-amber-500" />
            Grants could not be read in {grantsState.data?.errors.length} catalog(s).
          </span>
        )}
        {(items?.errors.length ?? 0) > 0 && (
          <span
            className="flex items-center gap-1.5 rounded-md border border-amber-500/50 bg-amber-500/10 px-2.5 py-1 text-xs text-foreground"
            role="status"
            title={items?.errors.map((e) => `${e.share_name}: ${e.error}`).join('\n')}
          >
            <TriangleAlert className="h-3.5 w-3.5 text-amber-500" />
            Your permissions do not cover {items?.errors.length} share(s), so their history settings are unknown.
          </span>
        )}
      </div>

      <div
        ref={boxRef}
        className="relative h-[calc(100vh-17rem)] min-h-[440px] rounded-lg border bg-card overflow-hidden"
      >
        {drawing && loading && (
          <div
            className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center bg-card/50"
            role="status"
          >
            <span className="flex items-center gap-2 rounded-md border bg-card px-3 py-2 text-sm shadow-sm">
              <Loader2 className="h-4 w-4 animate-spin" /> Updating the graph... <Elapsed />
            </span>
          </div>
        )}
        {drawing && (sel || isolate) && (
          <div className="absolute bottom-3 left-3 z-10 flex items-center gap-1 rounded-md border bg-card/90 p-1 shadow-sm">
            {isolate ? (
              <span className="inline-flex items-center gap-2 px-2 text-xs">
                Focused on <span className="font-mono">{graph.nodes.find((n) => n.key === isolate)?.label ?? ''}</span>
              </span>
            ) : (
              sel && (
                <Button variant="ghost" size="sm" onClick={() => setIsolate(sel)}>
                  Focus on this path
                </Button>
              )
            )}
            {isolate && (
              <Button variant="ghost" size="sm" onClick={() => setIsolate(null)}>
                Exit focus
              </Button>
            )}
            {sel && (
              <Button variant="ghost" size="sm" onClick={() => setSel(null)}>
                Clear selection
              </Button>
            )}
          </div>
        )}
        {drawing && (
          <div className="absolute right-3 top-3 z-10 flex items-center gap-1 rounded-md border bg-card/90 p-1 shadow-sm">
            <Button variant="ghost" size="sm" aria-label="Zoom in" onClick={() => zoomAt(1.25, size.w / 2, size.h / 2)}>
              <ZoomIn className="h-4 w-4" />
            </Button>
            <Button variant="ghost" size="sm" aria-label="Zoom out" onClick={() => zoomAt(0.8, size.w / 2, size.h / 2)}>
              <ZoomOut className="h-4 w-4" />
            </Button>
            <Button
              variant="ghost"
              size="sm"
              aria-label="Fit graph to window"
              onClick={() => {
                userMoved.current = false;
                fitView();
              }}
            >
              <Maximize2 className="h-4 w-4 mr-1" /> Fit
            </Button>
            <span className="px-2 text-xs text-muted-foreground tabular-nums">{Math.round(view.k * 100)}%</span>
          </div>
        )}
        {error ? (
          <p className="p-6 text-sm text-destructive">{error}</p>
        ) : inventory.loading && !inventory.data ? (
          <Blank spinner title="Finding what you can load...">
            <Elapsed /> Reading catalog and share names from Unity Catalog.
          </Blank>
        ) : inv.catalogs.length === 0 && inv.shares.length === 0 ? (
          <Blank title="Nothing you can see yet">
            Customs runs as you, so it only shows what your Unity Catalog grants let you see.
            {scope.sharePrefix && (
              <>
                {' '}
                This deployment looks at shares named <code>{scope.sharePrefix}*</code>; either none exist on this
                metastore yet (the <code>setup_demo</code> job creates them), or you do not own them and are not a
                metastore admin.
              </>
            )}
          </Blank>
        ) : needsConfirm ? (
          <Blank title={`This loads ${fmtTables(want.tables)}`}>
            <p>
              That is a lot to fetch and lay out, so it can take a while. Fewer catalogs or schemas load faster, and
              everything stays collapsed until you open it.
            </p>
            <div className="flex justify-center pt-1">
              <Button size="sm" onClick={() => setConfirmedBig(want.sig)}>
                <TriangleAlert className="h-4 w-4 mr-1" /> Load anyway
              </Button>
            </div>
          </Blank>
        ) : !active ? (
          settling ? (
            <Blank spinner title="Getting your pick ready...">
              <Elapsed />{' '}
              {schemaInv.loading
                ? `Loading the schemas in ${fmtInt(pickCatalogs.size)} catalog(s).`
                : 'Applying your pick.'}
            </Blank>
          ) : (
            <Blank title="Choose what to load">
              <p>
                Nothing is loaded until you pick it. Choose <strong>Delta Shares</strong> and{' '}
                <strong>Catalogs &amp; schemas</strong> above, and only those load.
              </p>
              <p>
                {fmtInt(inv.shares.length)} share{inv.shares.length === 1 ? '' : 's'} and {fmtInt(inv.catalogs.length)}{' '}
                catalog
                {inv.catalogs.length === 1 ? '' : 's'} are available to you.
              </p>
              <div className="flex flex-wrap justify-center gap-2 pt-1">
                {pickShares.size > 0 && (
                  <Button size="sm" onClick={pickSourcesOfShares}>
                    Load the schemas these shares use
                  </Button>
                )}
                <Button size="sm" variant={pickShares.size > 0 ? 'outline' : 'default'} onClick={loadEverything}>
                  Load everything
                </Button>
              </div>
              {inv.catalogs.length > 3 && (
                <p className="flex items-center justify-center gap-1.5 text-amber-600 dark:text-amber-400">
                  <TriangleAlert className="h-4 w-4" /> Everything is {fmtInt(inv.catalogs.length)} catalogs; you will
                  be asked before more than {fmtInt(LARGE_LOAD)} tables load.
                </p>
              )}
            </Blank>
          )
        ) : loading && !objects.data ? (
          <Blank spinner title={`Loading ${fmtTables(want.tables)}...`}>
            <Elapsed />{' '}
            {[
              objects.loading && 'shared tables',
              access.loading && 'recipients',
              grants.loading && 'grants',
              policies.loading && 'policies',
            ]
              .filter(Boolean)
              .join(', ')}{' '}
            still loading. Big picks take longer the first time; after that they come from the cache.
          </Blank>
        ) : graph.nodes.length === 0 ? (
          <Blank title="Nothing to draw for this pick">
            None of the picked shares carry tables from the picked schemas. Pick more shares, or turn on{' '}
            <strong>Governance</strong> or <strong>Groups</strong> to see tables that are never shared.
          </Blank>
        ) : (
          <svg
            ref={svgRef}
            className="block h-full w-full select-none touch-none cursor-grab active:cursor-grabbing"
            role="img"
            aria-label="Graph of Unity Catalog tables, shares, recipients, groups and policies. Scroll to zoom, drag the background to pan."
            onPointerDown={startPan}
            onPointerMove={onMove}
            onPointerUp={onUp}
            onPointerLeave={onUp}
          >
            <rect width="100%" height="100%" fill="transparent" />
            <g ref={sceneRef} transform={`translate(${view.x} ${view.y}) scale(${view.k})`}>
              <defs>
                <pattern id="dots" width="22" height="22" patternUnits="userSpaceOnUse">
                  <circle cx="1" cy="1" r="1" className="fill-muted-foreground/15" />
                </pattern>
                {(['plain', 'lit', 'good', 'warn'] as const).map((m) => (
                  <marker
                    key={m}
                    id={`arrow-${m}`}
                    viewBox="0 0 10 10"
                    refX="9"
                    refY="5"
                    markerWidth="7"
                    markerHeight="7"
                    orient="auto-start-reverse"
                  >
                    <path
                      d="M 0 0 L 10 5 L 0 10 z"
                      fill={
                        m === 'lit'
                          ? 'var(--primary)'
                          : m === 'good'
                            ? STATUS_COLOR.good
                            : m === 'warn'
                              ? STATUS_COLOR.warn
                              : '#94a3b8'
                      }
                    />
                  </marker>
                ))}
              </defs>
              <rect width={W} height={H} fill="url(#dots)" />

              {/* trust zones: each band and label only shows when something is in it */}
              {hasZone.boundary && (
                <>
                  <rect
                    x={LAYER_X.share - 115}
                    y={14}
                    width={230}
                    height={H - 28}
                    rx={18}
                    fill="#ff5f46"
                    opacity={0.06}
                  />
                  <line
                    x1={LAYER_X.share + 115}
                    y1={14}
                    x2={LAYER_X.share + 115}
                    y2={H - 14}
                    stroke="#ff5f46"
                    strokeOpacity={0.5}
                    strokeDasharray="8 6"
                  />
                </>
              )}
              {hasZone.inside && (
                <text x={30} y={40} className="fill-muted-foreground text-[13px] font-semibold tracking-widest">
                  INSIDE THE WORKSPACE
                </text>
              )}
              {hasZone.boundary &&
                (() => {
                  // The boundary is a container too: collapse folds every share into one node; drag moves them all.
                  const shareKeys = graph.nodes.filter((n) => n.kind === 'share').map((n) => n.key);
                  const nShares = allShares.length - hiddenShares.size;
                  return (
                    <ContainerHeader
                      x0={LAYER_X.share - 115}
                      x1={LAYER_X.share + 115}
                      y0={14}
                      h={34}
                      collapsed={collapsed.has('shares')}
                      icon={Share2}
                      title="Sharing boundary"
                      meta={`${nShares}`}
                      color="#ff8a75"
                      onToggle={toggleUnlessDragged('shares')}
                      onDragStart={startBoxDrag(shareKeys)}
                    />
                  );
                })()}
              {hasZone.outside && (
                <text
                  x={W - 30}
                  y={40}
                  textAnchor="end"
                  className="fill-muted-foreground text-[13px] font-semibold tracking-widest"
                >
                  OUTSIDE
                </text>
              )}

              {clusterBoxes.map((c) => (
                <g key={c.auth}>
                  <rect
                    x={c.x}
                    y={c.y}
                    width={c.w}
                    height={c.h}
                    rx={28}
                    fill={c.token ? STATUS_COLOR.warn : STATUS_COLOR.good}
                    fillOpacity={0.08}
                    stroke={c.token ? STATUS_COLOR.warn : STATUS_COLOR.good}
                    strokeOpacity={0.6}
                    strokeDasharray="6 5"
                  />
                  <text
                    x={c.x + c.w / 2}
                    y={c.y + 18}
                    textAnchor="middle"
                    className="text-[12px] font-medium"
                    fill={c.token ? STATUS_COLOR.warn : STATUS_COLOR.good}
                  >
                    {c.auth}
                  </text>
                </g>
              ))}

              {/* Unity Catalog containers: one box per catalog, a nested box per schema, each collapsible */}
              {(() => {
                const pts = (ns: GNode[]) =>
                  ns.map((n) => snap.get(n.key)).filter((v): v is { x: number; y: number } => !!v);
                const inCat = graph.nodes.filter((n) => (n.kind === 'table' || n.kind === 'policy') && n.catalog);
                const catalogs = [...new Set(inCat.map((n) => n.catalog as string))].sort();
                // Horizontal extent of a set of members, from where they actually are.
                const span = (ns: GNode[]) => {
                  let x0 = Infinity;
                  let x1 = -Infinity;
                  for (const n of ns) {
                    const p = snap.get(n.key);
                    const pad = BOX_PAD[n.kind];
                    if (!p || !pad) continue;
                    x0 = Math.min(x0, p.x - pad.l);
                    x1 = Math.max(x1, p.x + pad.r);
                  }
                  return { x0, x1 };
                };
                return catalogs.map((c) => {
                  const members = inCat.filter((n) => n.catalog === c);
                  const ps = pts(members);
                  if (!ps.length) return null;
                  const { x0: cx0, x1: cx1 } = span(members);
                  const schemaKeys = [...new Set(members.map((n) => n.schema).filter((x): x is string => !!x))].sort();
                  const boxes = schemaKeys
                    .map((sk) => {
                      const sp = pts(members.filter((n) => n.schema === sk));
                      if (!sp.length) return null;
                      const ys = sp.map((v) => v.y);
                      const sx = span(members.filter((n) => n.schema === sk));
                      return {
                        key: sk,
                        x0: sx.x0 + 12,
                        x1: sx.x1 - 12,
                        y0: Math.min(...ys) - 82,
                        y1: Math.max(...ys) + 112,
                        n: members.filter((n) => n.schema === sk && n.kind === 'table').length,
                      };
                    })
                    .filter(
                      (b): b is { key: string; x0: number; x1: number; y0: number; y1: number; n: number } => !!b
                    );
                  const ys = ps.map((v) => v.y);
                  const y0 = (boxes.length ? Math.min(...boxes.map((b) => b.y0)) : Math.min(...ys) - 82) - 46;
                  const y1 = (boxes.length ? Math.max(...boxes.map((b) => b.y1)) : Math.max(...ys) + 112) + 12;
                  const cKey = `catalog:${c}`;
                  const cCollapsed = collapsed.has(cKey);
                  const schemaCount = allScopes.find((a) => a.catalog === c)?.schemas.length ?? schemaKeys.length;
                  return (
                    <g key={c}>
                      <rect
                        x={cx0}
                        y={y0}
                        width={cx1 - cx0}
                        height={y1 - y0}
                        rx={14}
                        fill="#94a3b8"
                        fillOpacity={0.05}
                        stroke="#94a3b8"
                        strokeOpacity={0.45}
                        strokeWidth={1.25}
                        style={{ cursor: 'move' }}
                        onPointerDown={startBoxDrag(members.map((n) => n.key))}
                      />
                      <ContainerHeader
                        x0={cx0}
                        x1={cx1}
                        y0={y0}
                        h={40}
                        collapsed={cCollapsed}
                        icon={Newspaper}
                        title={c}
                        meta={`catalog, ${schemaCount} schema${schemaCount === 1 ? '' : 's'}`}
                        bold
                        onToggle={toggleUnlessDragged(cKey)}
                        onDragStart={startBoxDrag(members.map((n) => n.key))}
                      />
                      {boxes.map((b) => {
                        const sKey = `schema:${b.key}`;
                        const sx0 = b.x0;
                        const sx1 = b.x1;
                        return (
                          <g key={b.key}>
                            <rect
                              x={sx0}
                              y={b.y0}
                              width={sx1 - sx0}
                              height={b.y1 - b.y0}
                              rx={10}
                              fill="#94a3b8"
                              fillOpacity={0.05}
                              stroke="#94a3b8"
                              strokeOpacity={0.3}
                              strokeDasharray="5 4"
                              style={{ cursor: 'move' }}
                              onPointerDown={startBoxDrag(members.filter((n) => n.schema === b.key).map((n) => n.key))}
                            />
                            <ContainerHeader
                              x0={sx0}
                              x1={sx1}
                              y0={b.y0}
                              h={30}
                              collapsed={collapsed.has(sKey)}
                              icon={Database}
                              title={b.key.split('.')[1]}
                              meta={
                                collapsed.has(sKey)
                                  ? 'schema, collapsed'
                                  : `schema, ${b.n} table${b.n === 1 ? '' : 's'}`
                              }
                              onToggle={toggleUnlessDragged(sKey)}
                              onDragStart={startBoxDrag(members.filter((n) => n.schema === b.key).map((n) => n.key))}
                            />
                          </g>
                        );
                      })}
                    </g>
                  );
                });
              })()}

              {/* Internal groups container, collapsible like the catalogs */}
              {groups &&
                (() => {
                  const gs = graph.nodes.filter((n) => n.kind === 'group');
                  const ps = gs.map((n) => snap.get(n.key)).filter((v): v is { x: number; y: number } => !!v);
                  if (!ps.length) return null;
                  const x0 = Math.min(...ps.map((v) => v.x)) - 110;
                  const x1 = Math.max(...ps.map((v) => v.x)) + 110;
                  const y0 = Math.min(...ps.map((v) => v.y)) - 82;
                  const y1 = Math.max(...ps.map((v) => v.y)) + 78;
                  const n = (grants.data ?? []).reduce((acc, g) => acc.add(g.grantee), new Set<string>()).size;
                  return (
                    <g>
                      <rect
                        x={x0}
                        y={y0}
                        width={x1 - x0}
                        height={y1 - y0}
                        rx={12}
                        fill="#38bdf8"
                        fillOpacity={0.05}
                        stroke="#38bdf8"
                        strokeOpacity={0.4}
                        strokeWidth={1.25}
                        style={{ cursor: 'move' }}
                        onPointerDown={startBoxDrag(gs.map((n) => n.key))}
                      />
                      <ContainerHeader
                        x0={x0}
                        x1={x1}
                        y0={y0}
                        h={34}
                        collapsed={collapsed.has('groups')}
                        icon={Users}
                        title="Internal groups"
                        meta={`${n}`}
                        color="#7dd3fc"
                        onToggle={toggleUnlessDragged('groups')}
                        onDragStart={startBoxDrag(gs.map((n) => n.key))}
                      />
                    </g>
                  );
                })()}

              {/* edges */}
              {graph.edges.map((e) => {
                if (e.kind === 'contains') return null; // the catalog panel shows containment
                const a = snap.get(e.from);
                const b = snap.get(e.to);
                if (!a || !b) return null;
                const ra = extent(graph.nodes.find((n) => n.key === e.from)?.kind ?? 'table');
                const rb = extent(graph.nodes.find((n) => n.key === e.to)?.kind ?? 'table');
                // Side ports: edges leave and enter nodes horizontally at the node's equator, so they
                // never run down through the labels stacked under each node.
                const dir = b.x >= a.x ? 1 : -1;
                const x1 = a.x + dir * (ra + 3);
                const y1 = a.y;
                const x2 = b.x - dir * (rb + 7);
                const y2 = b.y;
                const k = Math.max(40, Math.abs(x2 - x1) / 2) * dir;
                const c1x = x1 + k;
                const c2x = x2 - k;
                const d = `M ${x1} ${y1} C ${c1x} ${y1}, ${c2x} ${y2}, ${x2} ${y2}`;
                const on = anyFocus && edgeLit(e);
                const dim = anyFocus && !on;
                const st = EDGE_STYLE[e.kind];
                const colored: string | null = null; // edges stay neutral; findings live on node badges
                const stroke = on ? 'var(--primary)' : (colored ?? '#94a3b8');
                const showLabel = e.label && ((groups && e.kind === 'group') || edgeSel?.id === e.id);
                // Group labels sit near the group end, in the open space left of the catalog panel.
                const t = e.kind === 'group' ? 0.62 : 0.5;
                const u = 1 - t;
                const lx = u * u * u * x1 + 3 * u * u * t * c1x + 3 * u * t * t * c2x + t * t * t * x2;
                const ly = u * u * u * y1 + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y2;
                return (
                  <g key={e.id} data-edge={e.id} style={{ opacity: dim ? 0.12 : 1, transition: 'opacity 180ms' }}>
                    <path
                      d={d}
                      fill="none"
                      stroke="transparent"
                      strokeWidth={16}
                      style={{ cursor: 'pointer', pointerEvents: 'stroke' }}
                      onClick={() => {
                        setSelNode(null);
                        setSelEdge((cur) => (cur === e.id ? null : e.id));
                      }}
                    >
                      <title>{e.meta ? 'Click to review or remediate' : (e.label ?? '')}</title>
                    </path>
                    <path
                      pointerEvents="none"
                      d={d}
                      fill="none"
                      stroke={stroke}
                      strokeOpacity={on ? 1 : st.opacity}
                      strokeWidth={on ? st.width + 1.25 : st.width}
                      strokeDasharray={st.dash}
                      markerEnd={`url(#arrow-${on ? 'lit' : colored ? (e.status as string) : 'plain'})`}
                    />
                    {showLabel && (
                      <text
                        x={lx}
                        y={ly - 6}
                        textAnchor="middle"
                        className="text-[11px] font-mono fill-foreground"
                        stroke="var(--card)"
                        strokeWidth={4}
                        style={{ paintOrder: 'stroke' }}
                      >
                        {e.label}
                      </text>
                    )}
                  </g>
                );
              })}

              {/* nodes */}
              {graph.nodes.map((n) => {
                if (n.kind === 'schema') return null; // drawn as the catalog panel
                const p = snap.get(n.key);
                if (!p) return null;
                const spec = KIND[n.kind];
                const Icon = n.icon ?? spec.icon;
                const on = anyFocus && lit.has(n.key);
                const dim = anyFocus && !on;
                // Badge = the worst finding (collapsed boxes roll up their members' issues).
                const fs = gov ? findingsOf(n) : [];
                const issues = fs.filter((f) => f.severity !== 'good');
                const badge = !fs.length
                  ? null
                  : n.members
                    ? issues.length
                      ? { severity: issues[0].severity, text: `${issues.length} to review` }
                      : { severity: 'good' as Severity, text: 'Controls in place' }
                    : { severity: fs[0].severity, text: fs[0].short + (fs.length > 1 ? `  +${fs.length - 1}` : '') };
                const bw = badge ? badge.text.length * 6.6 + 30 : 0;
                const ext = extent(n.kind);
                return (
                  <g
                    key={n.key}
                    transform={`translate(${p.x} ${p.y})`}
                    style={{ opacity: dim ? 0.22 : 1, transition: 'opacity 180ms', cursor: 'grab' }}
                    onPointerDown={onDown(n.key)}
                    onDoubleClick={() => setIsolate((cur) => (cur === n.key ? null : n.key))}
                    onPointerEnter={() => setHover(n.key)}
                    onPointerLeave={() => setHover(null)}
                    role="button"
                    aria-label={`${spec.name} ${n.label}`}
                    aria-pressed={sel === n.key}
                  >
                    {sel === n.key && <circle r={ext + 6} fill="none" stroke="var(--primary)" strokeWidth={2} />}
                    {n.kind === 'policy' ? (
                      <rect
                        x={-spec.r}
                        y={-spec.r}
                        width={spec.r * 2}
                        height={spec.r * 2}
                        rx={6}
                        transform="rotate(45)"
                        fill={spec.color}
                        fillOpacity={0.18}
                        stroke={spec.color}
                        strokeWidth={2}
                      />
                    ) : (
                      <circle r={spec.r} fill={spec.color} fillOpacity={0.18} stroke={spec.color} strokeWidth={2} />
                    )}
                    <Icon
                      x={-spec.r * 0.5}
                      y={-spec.r * 0.5}
                      width={spec.r}
                      height={spec.r}
                      color={spec.color}
                      strokeWidth={2}
                    />
                    <text
                      y={ext + 25}
                      textAnchor="middle"
                      className="text-[13px] font-mono font-medium fill-foreground"
                      stroke="var(--card)"
                      strokeWidth={4}
                      style={{ paintOrder: 'stroke' }}
                    >
                      {n.label}
                    </text>
                    <text
                      y={ext + 40}
                      textAnchor="middle"
                      className="text-[11px] fill-muted-foreground"
                      stroke="var(--card)"
                      strokeWidth={4}
                      style={{ paintOrder: 'stroke' }}
                    >
                      {n.sub}
                    </text>
                    {badge && (
                      <g transform={`translate(${-bw / 2} ${ext + 48})`}>
                        <rect
                          width={bw}
                          height={20}
                          rx={10}
                          fill={STATUS_COLOR[badge.severity]}
                          fillOpacity={0.16}
                          stroke={STATUS_COLOR[badge.severity]}
                          strokeOpacity={0.7}
                        />
                        <g transform="translate(7 4)">
                          <SeverityIcon severity={badge.severity} size={12} />
                        </g>
                        <text x={23} y={14} className="text-[11px] font-medium" fill={STATUS_COLOR[badge.severity]}>
                          {badge.text}
                        </text>
                      </g>
                    )}
                  </g>
                );
              })}
            </g>
          </svg>
        )}
      </div>

      {/* legend */}
      <div
        className={`flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-muted-foreground ${drawing ? '' : 'hidden'}`}
      >
        {(Object.keys(KIND) as Kind[])
          .filter((k) => (k === 'group' ? groups : k === 'policy' ? gov : true))
          .map((k) => (
            <span key={k} className="flex items-center gap-1.5">
              <span
                className={`inline-block h-3 w-3 border-2 ${k === 'schema' ? 'rounded-sm' : 'rounded-full'}`}
                style={{ borderColor: KIND[k].color, background: `${KIND[k].color}30` }}
              />
              {KIND[k].name}
            </span>
          ))}
        {gov && (
          <>
            <span className="flex items-center gap-1.5" style={{ color: STATUS_COLOR.good }}>
              <ShieldCheck className="h-3.5 w-3.5" /> control in place
            </span>
            <span className="flex items-center gap-1.5" style={{ color: STATUS_COLOR.warn }}>
              <TriangleAlert className="h-3.5 w-3.5" /> warning
            </span>
            <span className="flex items-center gap-1.5" style={{ color: STATUS_COLOR.info }}>
              <Info className="h-3.5 w-3.5" /> info
            </span>
            <span className="text-muted-foreground">(rules set under Rules)</span>
          </>
        )}
        <span className="flex items-center gap-1.5">
          <KeyRound className="h-3 w-3" /> Drag to rearrange; click a node or arrow to act; double-click to focus its
          path (Esc exits)
        </span>
      </div>

      <div
        className={`min-h-16 rounded-lg border border-dashed px-4 py-3 text-sm space-y-3 ${drawing || log.length || actionError ? '' : 'hidden'}`}
      >
        {edgeSel ? (
          <EdgeDetail edge={edgeSel} nodes={graph.nodes} />
        ) : focused ? (
          <div className="space-y-1">
            <div className="font-medium text-foreground">
              {KIND[focused.kind].name}: <span className="font-mono">{focused.label}</span>
            </div>
            {focused.detail.map((d) => (
              <p key={d} className="text-muted-foreground">
                {d}
              </p>
            ))}
          </div>
        ) : !drawing ? null : (
          <p className="text-muted-foreground">
            Hover or click any node to trace what it can reach. Click a node or an arrow to see its findings and fix
            them.
          </p>
        )}
        {focused && !edgeSel && focusedFindings.length > 0 && (
          <ul className="space-y-1.5" aria-label="Posture findings">
            {focusedFindings.map((f) => {
              const fixAction = sel === focused.key && f.fix ? actions.find((a) => a.fixKind === f.fix) : undefined;
              return (
                <li key={`${f.ruleId}-${f.target}`} className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <SeverityIcon severity={f.severity} />
                  <span className="font-medium" style={{ color: STATUS_COLOR[f.severity] }}>
                    {ruleTitle(f.ruleId)}
                  </span>
                  <span className="text-muted-foreground">{f.detail}</span>
                  {fixAction && (
                    <FixButton
                      label={`Fix: ${fixAction.label}`}
                      title={fixAction.title}
                      fixes={fixAction.fixes}
                      picker={fixAction.picker}
                      preflight={fixAction.preflight}
                      variant="outline"
                      onApplied={applied}
                    />
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {actions.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 border-t pt-3">
            <span className="text-xs font-medium text-muted-foreground mr-1">Remediate:</span>
            {actions.map((a) => (
              <span key={a.id} className="inline-flex items-center gap-1.5" title={a.hint}>
                <FixButton
                  label={a.label}
                  title={a.title}
                  fixes={a.fixes}
                  picker={a.picker}
                  preflight={a.preflight}
                  variant={a.variant}
                  onApplied={applied}
                />
              </span>
            ))}
          </div>
        )}
        {(sel || edgeSel) && actions.length === 0 && (
          <p className="text-xs text-muted-foreground">
            {focused?.members
              ? 'Expand this box to act on individual items.'
              : 'Nothing to remediate here; this is a control, not an access path.'}
          </p>
        )}
        {actionError && <p className="text-destructive text-sm">Unity Catalog refused the change: {actionError}</p>}
      </div>

      <RemediationLog
        entries={log}
        onUndo={async (entry) => {
          const err = await undoEntry(entry);
          if (err) {
            setActionError(err);
            return;
          }
          setActionError(null);
          setLog((cur) => cur.map((e) => (e.id === entry.id ? { ...e, undone: true } : e)));
          onChanged();
        }}
      />
    </div>
  );
}

function SeverityIcon({ severity, size = 14 }: { severity: Severity; size?: number }) {
  const Icon = severity === 'warn' ? TriangleAlert : severity === 'info' ? Info : ShieldCheck;
  return <Icon width={size} height={size} color={STATUS_COLOR[severity]} strokeWidth={2.25} aria-label={severity} />;
}

function EdgeDetail({ edge, nodes }: { edge: GEdge; nodes: GNode[] }) {
  const from = nodes.find((n) => n.key === edge.from);
  const to = nodes.find((n) => n.key === edge.to);
  const what: Record<EdgeKind, string> = {
    contains: 'contains',
    shares: 'is shared through',
    grants: 'is granted to',
    group: 'is read by',
    protects: 'protects',
    reads: 'is read by',
  };
  return (
    <div className="space-y-1">
      <div className="font-medium text-foreground">
        <span className="font-mono">{from?.label}</span> {what[edge.kind]}{' '}
        <span className="font-mono">{to?.label}</span>
      </div>
      {edge.label && <p className="text-muted-foreground">{edge.label}</p>}
    </div>
  );
}

/** Everything upstream and downstream of a node along flow edges (not catalog containment). */
function pathOf(start: string, edges: GEdge[]): Set<string> {
  const on = new Set<string>([start]);
  const flow = edges.filter((e) => e.kind !== 'contains');
  for (const dir of ['down', 'up'] as const) {
    const stack = [start];
    while (stack.length) {
      const cur = stack.pop() as string;
      for (const e of flow) {
        const nx = dir === 'down' ? (e.from === cur ? e.to : null) : e.to === cur ? e.from : null;
        if (nx && !on.has(nx)) {
          on.add(nx);
          stack.push(nx);
        }
      }
    }
  }
  if (start.startsWith('schema:')) for (const e of edges) if (e.kind === 'contains') on.add(e.to);
  return on;
}

/* ---------- collapsing catalogs, schemas and the groups container ---------- */

type Graph = { nodes: GNode[]; edges: GEdge[]; authOf: (key: string) => string };

/**
 * Replace everything inside a collapsed catalog or schema with one summary node (policies inside it are
 * dropped: they are internal to the box), and every group with one summary when the groups box is collapsed.
 * Edges are re-pointed and merged; a merged edge keeps its revoke action only if it stands for one grant.
 */
function collapseGraph(nodes: GNode[], edges: GEdge[], collapsed: Set<string>, authOf: (k: string) => string): Graph {
  if (collapsed.size === 0) return { nodes, edges, authOf };
  const target = (n: GNode): string | null | undefined => {
    if ((n.kind === 'table' || n.kind === 'policy') && n.catalog) {
      if (collapsed.has(`catalog:${n.catalog}`)) return n.kind === 'table' ? nk('table', `${n.catalog}.*`) : null;
      if (n.schema && collapsed.has(`schema:${n.schema}`))
        return n.kind === 'table' ? nk('table', `${n.schema}.*`) : null;
    }
    if (n.kind === 'group' && collapsed.has('groups')) return nk('group', '*');
    if (n.kind === 'share' && collapsed.has('shares')) return nk('share', '*');
    return undefined;
  };
  const map = new Map<string, string | null>();
  const summaries = new Map<string, GNode[]>();
  const out: GNode[] = [];
  for (const n of nodes) {
    const t = target(n);
    if (t === undefined) {
      out.push(n);
      continue;
    }
    map.set(n.key, t);
    if (t) summaries.set(t, [...(summaries.get(t) ?? []), n]);
  }
  for (const [key, members] of summaries) {
    const first = members[0];
    const isGroup = first.kind === 'group';
    const isShare = first.kind === 'share';
    const catalogLevel = key.endsWith('.*') && key.split('.').length === 2;
    out.push({
      key,
      kind: first.kind,
      label: isGroup
        ? 'internal groups'
        : isShare
          ? 'all shares'
          : catalogLevel
            ? (first.catalog ?? '')
            : scopeOf(`${first.schema}.x`).schemaName,
      sub: `${members.length} ${isGroup ? 'groups' : isShare ? 'shares' : 'tables'}, collapsed`,
      detail: [`Collapsed. Expand the box to see and act on each one:`, ...members.map((m) => m.label)],
      catalog: first.catalog,
      schema: catalogLevel ? undefined : first.schema,
      members: members.map((m) => m.key),
      icon: isGroup || isShare ? undefined : catalogLevel ? Newspaper : Database,
    });
  }
  const merged = new Map<string, GEdge & { count: number }>();
  for (const e of edges) {
    const from = map.has(e.from) ? map.get(e.from) : e.from;
    const to = map.has(e.to) ? map.get(e.to) : e.to;
    if (!from || !to || from === to) continue;
    const k = `${e.kind}|${from}|${to}`;
    const cur = merged.get(k);
    if (!cur) {
      merged.set(k, { ...e, from, to, count: 1 });
      continue;
    }
    cur.count += 1;
    cur.meta = undefined;
    const labels = new Set([...(cur.label ?? '').split(', '), ...(e.label ?? '').split(', ')].filter(Boolean));
    cur.label =
      e.kind === 'group'
        ? [...labels].sort().join(', ')
        : e.kind === 'grants'
          ? `${cur.count} grants`
          : `${cur.count} tables`;
  }
  return { nodes: out, edges: [...merged.values()], authOf };
}

/** Clickable header strip for a container box; the chevron shows whether the box is collapsed. */
function ContainerHeader({
  x0,
  x1,
  y0,
  h,
  collapsed,
  icon: Icon,
  title,
  meta,
  bold,
  color = '#cbd5e1',
  onToggle,
  onDragStart,
}: {
  x0: number;
  x1: number;
  y0: number;
  h: number;
  collapsed: boolean;
  icon: (typeof KIND)[Kind]['icon'];
  title: string;
  meta: string;
  bold?: boolean;
  color?: string;
  onToggle: () => void;
  onDragStart: (e: ReactPointerEvent) => void;
}) {
  const r = Math.min(12, h / 2);
  const mid = y0 + h / 2;
  const Chevron = collapsed ? ChevronRight : ChevronDown;
  return (
    <g
      role="button"
      aria-label={`${collapsed ? 'Expand' : 'Collapse'} ${title}`}
      aria-expanded={!collapsed}
      style={{ cursor: 'pointer' }}
      onClick={onToggle}
      onPointerDown={onDragStart}
    >
      <path
        d={`M ${x0} ${y0 + r} a ${r} ${r} 0 0 1 ${r} -${r} H ${x1 - r} a ${r} ${r} 0 0 1 ${r} ${r} V ${y0 + h} H ${x0} Z`}
        fill={color}
        fillOpacity={0.12}
      />
      <Chevron x={x0 + 8} y={mid - 8} width={16} height={16} color={color} strokeWidth={2.25} />
      <Icon x={x0 + 28} y={mid - 9} width={18} height={18} color={color} strokeWidth={2} />
      <text
        x={x0 + 54}
        y={mid + 5}
        className={`${bold ? 'text-[14px] font-semibold' : 'text-[13px]'} font-mono fill-foreground`}
      >
        {title}
      </text>
      <text x={x1 - 12} y={mid + 4} textAnchor="end" className="text-[11px] fill-muted-foreground">
        {meta}
      </text>
    </g>
  );
}

/** Centered message for the graph pane when there is nothing to draw (yet). */
function Blank({ title, spinner, children }: { title: string; spinner?: boolean; children?: ReactNode }) {
  return (
    <div className="flex h-full items-center justify-center p-8" role="status" aria-busy={spinner || undefined}>
      <div className="max-w-lg space-y-2 text-center text-sm text-muted-foreground">
        {spinner ? (
          <Loader2 className="mx-auto h-8 w-8 animate-spin text-primary" />
        ) : (
          <Layers className="mx-auto h-8 w-8 opacity-50" />
        )}
        <p className="text-base font-medium text-foreground">{title}</p>
        {children}
      </div>
    </div>
  );
}

/** Seconds since this mounted, so a slow load visibly progresses. */
function Elapsed() {
  const [t0] = useState(() => Date.now());
  const [now, setNow] = useState(t0);
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  const s = Math.round((now - t0) / 1000);
  return s >= 2 ? <span className="tabular-nums">({s}s)</span> : null;
}
