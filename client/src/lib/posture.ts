/**
 * Posture rules for Delta Sharing. Each rule looks at the live UC metadata the graph already loads and
 * emits findings against graph nodes. Risk rules have a user-settable severity (warn / info / off) and
 * optional thresholds; control rules (things done right) can be switched on or off. Settings are kept
 * in this browser's localStorage.
 */

export type Severity = 'warn' | 'info' | 'good';
export type RiskSetting = 'warn' | 'info' | 'off';
export type ControlSetting = 'on' | 'off';

/** What a finding can be fixed with, matched to the remediation actions the graph offers. */
export type FixKind = 'revoke_recipient' | 'stop_history' | 'narrow_rows' | 'remove_table' | 'downgrade_group';

export type Finding = {
  /** Graph node key, e.g. `share:pspd_demo_field_office_ny` or `table:cat.schema.table`. */
  target: string;
  ruleId: string;
  severity: Severity;
  /** Badge text, a few words. */
  short: string;
  /** One sentence for the detail panel. */
  detail: string;
  fix?: FixKind;
};

export type PostureCtx = {
  objects: {
    share_name: string;
    source_table: string;
    recipient_sees_as: string;
    row_scope: string;
    columns_exposed: string;
  }[];
  access: { share_name: string; recipient_name: string; auth_method: string; token_expires: string }[];
  grants: { table_fqn: string; grantee: string; privileges: string }[];
  policies: { table_fqn: string; kind: string }[];
  items: { share_name: string; recipient_sees_as: string; history_sharing: string; cdf_shared: string }[];
  now: Date;
};

type Param = { key: string; label: string; type: 'number' | 'list'; default: number | string; hint?: string };

type RuleBase = { id: string; title: string; description: string; params?: Param[] };
export type RiskRule = RuleBase & {
  kind: 'risk';
  defaultSetting: RiskSetting;
  evaluate: (ctx: PostureCtx, p: Record<string, number | string>) => Omit<Finding, 'ruleId' | 'severity'>[];
};
export type ControlRule = RuleBase & {
  kind: 'control';
  defaultSetting: ControlSetting;
  evaluate: (ctx: PostureCtx, p: Record<string, number | string>) => Omit<Finding, 'ruleId' | 'severity'>[];
};
export type Rule = RiskRule | ControlRule;

const cols = (s: string) => (s ?? '').split(', ').filter(Boolean);
const list = (v: number | string) =>
  String(v)
    .split(',')
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
const short = (name: string) => name.replace(/^pspd_demo_/, '');
const isToken = (auth: string) => auth.includes('token');

export const RULES: Rule[] = [
  {
    id: 'bearer_token',
    kind: 'risk',
    title: 'Bearer-token recipient',
    description: 'Open sharing with a long-lived bearer token. Anyone holding the token can read the share until it expires.',
    defaultSetting: 'warn',
    evaluate: (ctx) =>
      [...new Map(ctx.access.filter((a) => isToken(a.auth_method)).map((a) => [a.recipient_name, a])).values()].map((a) => ({
        target: `recipient:${a.recipient_name}`,
        short: 'Long-lived token',
        detail: `${short(a.recipient_name)} authenticates with a bearer token; prefer OIDC federation or Databricks-to-Databricks.`,
        fix: 'revoke_recipient' as const,
      })),
  },
  {
    id: 'token_lifetime',
    kind: 'risk',
    title: 'Token valid too long',
    description: 'A recipient token stays valid for longer than the allowed number of days.',
    defaultSetting: 'warn',
    params: [{ key: 'days', label: 'Max days', type: 'number', default: 90 }],
    evaluate: (ctx, p) => {
      const max = Number(p.days);
      const out: Omit<Finding, 'ruleId' | 'severity'>[] = [];
      const seen = new Set<string>();
      for (const a of ctx.access) {
        if (!isToken(a.auth_method) || !a.token_expires || seen.has(a.recipient_name)) continue;
        seen.add(a.recipient_name);
        const days = Math.ceil((new Date(a.token_expires.replace(' ', 'T') + 'Z').getTime() - ctx.now.getTime()) / 86_400_000);
        if (Number.isFinite(days) && days > max)
          out.push({
            target: `recipient:${a.recipient_name}`,
            short: `Token valid ${days}d`,
            detail: `${short(a.recipient_name)}'s token is valid for ${days} more days (limit ${max}).`,
            fix: 'revoke_recipient',
          });
      }
      return out;
    },
  },
  {
    id: 'history_shared',
    kind: 'risk',
    title: 'History shared',
    description: 'Recipients can time-travel to past versions of a shared table, including rows since deleted.',
    defaultSetting: 'warn',
    evaluate: (ctx) => {
      const shares = new Set(ctx.items.filter((i) => i.history_sharing === 'ENABLED').map((i) => i.share_name));
      return [...shares].map((s) => ({
        target: `share:${s}`,
        short: 'History shared',
        detail: `${short(s)} shares table history, so recipients can read past versions.`,
        fix: 'stop_history' as const,
      }));
    },
  },
  {
    id: 'cdf_shared',
    kind: 'risk',
    title: 'Change data feed shared',
    description: 'Recipients get row-level change history (inserts, updates, deletes) for a shared table.',
    defaultSetting: 'warn',
    evaluate: (ctx) => {
      const shares = new Set(ctx.items.filter((i) => i.cdf_shared === 'true' && i.history_sharing === 'ENABLED').map((i) => i.share_name));
      return [...shares].map((s) => ({
        target: `share:${s}`,
        short: 'Change feed shared',
        detail: `${short(s)} includes the change data feed: every insert, update and delete is visible to recipients.`,
        fix: 'stop_history' as const,
      }));
    },
  },
  {
    id: 'sensitive_columns',
    kind: 'risk',
    title: 'Sensitive identifier leaves',
    description: 'A shared table exposes one of the listed identifier columns.',
    defaultSetting: 'warn',
    params: [{ key: 'columns', label: 'Columns', type: 'list', default: 'traveler_key, importer_key', hint: 'comma-separated' }],
    evaluate: (ctx, p) => {
      const watch = list(p.columns);
      const byTable = new Map<string, Set<string>>();
      for (const o of ctx.objects)
        for (const c of cols(o.columns_exposed))
          if (watch.includes(c.toLowerCase())) byTable.set(o.source_table, (byTable.get(o.source_table) ?? new Set()).add(c));
      return [...byTable].map(([t, cs]) => ({
        target: `table:${t}`,
        short: `${[...cs][0]} leaves`,
        detail: `${t.split('.').pop()} shares ${[...cs].join(', ')}, which identifies individuals.`,
        fix: 'remove_table' as const,
      }));
    },
  },
  {
    id: 'unfiltered_sensitive',
    kind: 'risk',
    title: 'All rows of a sensitive table',
    description: 'A table with a listed identifier column is shared with no row filter.',
    defaultSetting: 'warn',
    params: [{ key: 'columns', label: 'Columns', type: 'list', default: 'traveler_key, importer_key', hint: 'comma-separated' }],
    evaluate: (ctx, p) => {
      const watch = list(p.columns);
      const shares = new Set(
        ctx.objects
          .filter((o) => o.row_scope === 'All rows' && cols(o.columns_exposed).some((c) => watch.includes(c.toLowerCase())))
          .map((o) => o.share_name),
      );
      return [...shares].map((s) => ({
        target: `share:${s}`,
        short: 'All rows, sensitive',
        detail: `${short(s)} shares every row of a table with identifier columns. Narrow it with a partition filter.`,
        fix: 'narrow_rows' as const,
      }));
    },
  },
  {
    id: 'modify_on_shared',
    kind: 'risk',
    title: 'Group can change shared data',
    description: 'An internal group holds MODIFY on a table that is shared out, so it can change what recipients see.',
    defaultSetting: 'info',
    evaluate: (ctx) => {
      const shared = new Set(ctx.objects.map((o) => o.source_table));
      const groups = new Map<string, string[]>();
      for (const g of ctx.grants)
        if (g.privileges.includes('MODIFY') && shared.has(g.table_fqn)) groups.set(g.grantee, [...(groups.get(g.grantee) ?? []), g.table_fqn]);
      return [...groups].map(([g, ts]) => ({
        target: `group:${g}`,
        short: 'Can modify shared data',
        detail: `${short(g)} can MODIFY ${ts.map((t) => t.split('.').pop()).join(', ')}, which is shared out.`,
        fix: 'downgrade_group' as const,
      }));
    },
  },
  {
    id: 'broad_recipient',
    kind: 'risk',
    title: 'Recipient reaches many shares',
    description: 'A single recipient has been granted more than the allowed number of shares.',
    defaultSetting: 'info',
    params: [{ key: 'max', label: 'Max shares', type: 'number', default: 1 }],
    evaluate: (ctx, p) => {
      const max = Number(p.max);
      const by = new Map<string, Set<string>>();
      for (const a of ctx.access) by.set(a.recipient_name, (by.get(a.recipient_name) ?? new Set()).add(a.share_name));
      return [...by]
        .filter(([, s]) => s.size > max)
        .map(([r, s]) => ({
          target: `recipient:${r}`,
          short: `Reaches ${s.size} shares`,
          detail: `${short(r)} can read ${s.size} shares (limit ${max}): ${[...s].map(short).join(', ')}.`,
          fix: 'revoke_recipient' as const,
        }));
    },
  },
  {
    id: 'orphan_share',
    kind: 'risk',
    title: 'Share with no recipients',
    description: 'A share exists but nobody is granted it. Usually leftover; remove it or grant it on purpose.',
    defaultSetting: 'info',
    evaluate: (ctx) => {
      const granted = new Set(ctx.access.map((a) => a.share_name));
      return [...new Set(ctx.objects.map((o) => o.share_name))]
        .filter((s) => !granted.has(s))
        .map((s) => ({ target: `share:${s}`, short: 'No recipients', detail: `${short(s)} is not granted to anyone.` }));
    },
  },
  // ---------- controls ----------
  {
    id: 'snapshot_only',
    kind: 'control',
    title: 'Snapshot only',
    description: 'Every table in the share is shared without history.',
    defaultSetting: 'on',
    evaluate: (ctx) => {
      const by = new Map<string, string[]>();
      for (const i of ctx.items) by.set(i.share_name, [...(by.get(i.share_name) ?? []), i.history_sharing]);
      return [...by]
        .filter(([, h]) => h.length > 0 && h.every((x) => x === 'DISABLED'))
        .map(([s]) => ({ target: `share:${s}`, short: 'Snapshot only', detail: `${short(s)} shares current data only; no past versions.` }));
    },
  },
  {
    id: 'row_scoped',
    kind: 'control',
    title: 'Rows scoped by partition',
    description: 'The share sends only some rows of a table, using a partition filter.',
    defaultSetting: 'on',
    evaluate: (ctx) =>
      [...new Set(ctx.objects.filter((o) => o.row_scope !== 'All rows').map((o) => o.share_name))].map((s) => ({
        target: `share:${s}`,
        short: 'Rows scoped',
        detail: `${short(s)} sends a filtered subset: ${ctx.objects.find((o) => o.share_name === s && o.row_scope !== 'All rows')?.row_scope.toLowerCase()}.`,
      })),
  },
  {
    id: 'federated_auth',
    kind: 'control',
    title: 'No shared secret',
    description: 'The recipient authenticates with OIDC federation or Databricks-to-Databricks, not a bearer token.',
    defaultSetting: 'on',
    evaluate: (ctx) =>
      [...new Map(ctx.access.filter((a) => !isToken(a.auth_method)).map((a) => [a.recipient_name, a])).values()].map((a) => ({
        target: `recipient:${a.recipient_name}`,
        short: 'No shared secret',
        detail: `${short(a.recipient_name)} uses ${a.auth_method.replace(/^Open sharing, /, '')}; there is no long-lived token to leak.`,
      })),
  },
  {
    id: 'row_filter_mask',
    kind: 'control',
    title: 'Row filter or column mask',
    description: 'The table carries a row filter and/or column mask that applies per user at query time.',
    defaultSetting: 'on',
    evaluate: (ctx) => {
      const by = new Map<string, Set<string>>();
      for (const p of ctx.policies) by.set(p.table_fqn, (by.get(p.table_fqn) ?? new Set()).add(p.kind));
      return [...by].map(([t, kinds]) => ({
        target: `table:${t}`,
        short: kinds.size > 1 ? 'Row filter + mask' : [...kinds][0],
        detail: `${t.split('.').pop()} is protected by: ${[...kinds].join(' and ').toLowerCase()}.`,
      }));
    },
  },
  {
    id: 'never_shared',
    kind: 'control',
    title: 'Never shared',
    description: 'The table is used internally and is not in any share.',
    defaultSetting: 'on',
    evaluate: (ctx) => {
      const shared = new Set(ctx.objects.map((o) => o.source_table));
      const internal = new Set([...ctx.grants.map((g) => g.table_fqn), ...ctx.policies.map((p) => p.table_fqn)]);
      return [...internal]
        .filter((t) => !shared.has(t))
        .map((t) => ({ target: `table:${t}`, short: 'Never shared', detail: `${t.split('.').pop()} stays inside the workspace.` }));
    },
  },
];

/* ---------- settings ---------- */

export type PostureSettings = {
  version: 1;
  rules: Record<string, { setting: RiskSetting | ControlSetting; params: Record<string, number | string> }>;
};

const STORAGE_KEY = 'customs.posture.v1';

export function defaultSettings(): PostureSettings {
  return {
    version: 1,
    rules: Object.fromEntries(
      RULES.map((r) => [r.id, { setting: r.defaultSetting, params: Object.fromEntries((r.params ?? []).map((p) => [p.key, p.default])) }]),
    ),
  };
}

/** Saved settings merged over defaults, so new rules show up and removed ones are ignored. */
export function loadSettings(storage: Pick<Storage, 'getItem'> | undefined = globalThis.localStorage): PostureSettings {
  const base = defaultSettings();
  try {
    const raw = storage?.getItem(STORAGE_KEY);
    if (!raw) return base;
    const saved = JSON.parse(raw) as Partial<PostureSettings>;
    if (saved.version !== 1 || !saved.rules) return base;
    for (const r of RULES) {
      const s = saved.rules[r.id];
      if (!s) continue;
      const valid = r.kind === 'risk' ? ['warn', 'info', 'off'] : ['on', 'off'];
      if (valid.includes(s.setting)) base.rules[r.id].setting = s.setting;
      for (const p of r.params ?? []) if (s.params && p.key in s.params) base.rules[r.id].params[p.key] = s.params[p.key];
    }
    return base;
  } catch {
    return base;
  }
}

export function saveSettings(s: PostureSettings, storage: Pick<Storage, 'setItem'> | undefined = globalThis.localStorage) {
  storage?.setItem(STORAGE_KEY, JSON.stringify(s));
}

/* ---------- evaluation ---------- */

const RANK: Record<Severity, number> = { warn: 0, info: 1, good: 2 };

export function evaluate(ctx: PostureCtx, settings: PostureSettings): Finding[] {
  const out: Finding[] = [];
  for (const r of RULES) {
    const s = settings.rules[r.id] ?? { setting: r.defaultSetting, params: {} };
    if (s.setting === 'off') continue;
    const severity: Severity = r.kind === 'control' ? 'good' : (s.setting as 'warn' | 'info');
    const params = { ...Object.fromEntries((r.params ?? []).map((p) => [p.key, p.default])), ...s.params };
    for (const f of r.evaluate(ctx, params)) out.push({ ...f, ruleId: r.id, severity });
  }
  return out;
}

/** Findings for one target, worst first. */
export function byTarget(findings: Finding[]): Map<string, Finding[]> {
  const m = new Map<string, Finding[]>();
  for (const f of findings) m.set(f.target, [...(m.get(f.target) ?? []), f]);
  for (const v of m.values()) v.sort((a, b) => RANK[a.severity] - RANK[b.severity]);
  return m;
}

export const ruleTitle = (id: string) => RULES.find((r) => r.id === id)?.title ?? id;
