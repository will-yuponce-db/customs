/**
 * Remediation options for a selected node or edge, built from edge metadata. Every option is a sequence
 * of the server's fixed, allowlisted statements with an exact inverse, so each one can be undone.
 */
import type { FixKind } from './posture';
import type { Action, Fix, PickFix } from './remediation';
import { fixOf, tableFacts } from './remediation';

export type ShareTableMeta = {
  t: 'share_table';
  share: string;
  table: string;
  alias: string;
  history: boolean;
  partition: { column: string; value: string } | null;
  partitionColumns: string[];
  restorable: boolean;
};
export type RecipientMeta = { t: 'recipient'; share: string; recipient: string };
export type GroupMeta = { t: 'group'; table: string; tableName: string; group: string; privileges: string[] };
export type EdgeMeta = ShareTableMeta | RecipientMeta | GroupMeta;

export type ActionItem = {
  id: string;
  /** Which posture finding this resolves, so findings can link straight to it. */
  fixKind?: FixKind;
  label: string;
  title: string;
  hint: string;
  fixes?: Fix[];
  picker?: PickFix;
  /** Checked when the dialog opens; a returned message blocks the action and explains why. */
  preflight?: () => Promise<string | null>;
  variant: 'destructive' | 'outline';
};

/** Delta Sharing only shares tables with deletion vectors WITH HISTORY, so a snapshot share is impossible. */
const snapshotPreflight = (tables: string[]) => async () => {
  const blocked: string[] = [];
  for (const t of tables) if ((await tableFacts(t)).deletionVectors) blocked.push(tname(t));
  return blocked.length
    ? `${blocked.join(', ')} ${blocked.length === 1 ? 'uses' : 'use'} deletion vectors, and Delta Sharing only shares such tables with history. To share a snapshot, the table owner first disables deletion vectors and runs REORG ... APPLY (PURGE).`
    : null;
};

const short = (s: string) => s.replace(/^pspd_demo_/, '');
const tname = (fqn: string) => fqn.split('.').pop() ?? fqn;

/* ---------- fix builders ---------- */

const addTable = (m: ShareTableMeta, over: Partial<Pick<ShareTableMeta, 'history' | 'partition'>> = {}): Action => ({
  action: 'add_table',
  share: m.share,
  table: m.table,
  alias: m.alias,
  history: over.history ?? m.history,
  partition: over.partition === undefined ? m.partition : over.partition,
});
const removeTable = (m: ShareTableMeta): Action => ({ action: 'remove_table', share: m.share, alias: m.alias });

export const removeFix = (m: ShareTableMeta): Fix =>
  fixOf(`rm-${m.share}-${m.alias}`, `Removed ${tname(m.table)} from ${short(m.share)}`, removeTable(m), addTable(m));

/** Re-share the same table, alias and row scope without history (remove, then add back). */
export const stopHistoryFix = (m: ShareTableMeta): Fix => ({
  id: `nh-${m.share}-${m.alias}`,
  label: `Stopped sharing history of ${tname(m.table)} in ${short(m.share)}`,
  steps: [
    { run: removeTable(m), undo: addTable(m) },
    { run: addTable(m, { history: false }), undo: removeTable(m) },
  ],
});

/** Keep only one partition value of a shared table (remove, then add back with a PARTITION clause). */
export const narrowPicker = (m: ShareTableMeta): PickFix => ({
  id: `nr-${m.share}-${m.alias}`,
  prompt: `Share only rows where ${m.partitionColumns[0]} is:`,
  load: async () => {
    const { column, values } = await tableFacts(m.table);
    if (!column) return { options: [], note: `${tname(m.table)} is not partitioned, so a share cannot filter its rows.` };
    return { options: values.filter((v) => v !== m.partition?.value) };
  },
  build: (value) => ({
    id: `nr-${m.share}-${m.alias}-${value}`,
    label: `Narrowed ${tname(m.table)} in ${short(m.share)} to ${m.partitionColumns[0]} = ${value}`,
    steps: [
      { run: removeTable(m), undo: addTable(m) },
      { run: addTable(m, { partition: { column: m.partitionColumns[0], value } }), undo: removeTable(m) },
    ],
  }),
});

export const recipientFix = (m: RecipientMeta): Fix =>
  fixOf(
    `rv-${m.share}-${m.recipient}`,
    `Revoked ${short(m.recipient)} on ${short(m.share)}`,
    { action: 'revoke_recipient', share: m.share, recipient: m.recipient },
    { action: 'grant_recipient', share: m.share, recipient: m.recipient },
  );

export const groupFix = (m: GroupMeta, privileges = m.privileges): Fix =>
  fixOf(
    `rg-${m.group}-${m.table}-${privileges.join('_')}`,
    `Revoked ${privileges.join(', ')} on ${m.tableName} from ${short(m.group).replace(/_/g, ' ')}`,
    { action: 'revoke_group', table: m.table, group: m.group, privileges },
    { action: 'grant_group', table: m.table, group: m.group, privileges },
  );

/* ---------- what to offer ---------- */

export function edgeActions(meta: EdgeMeta | undefined): ActionItem[] {
  if (!meta) return [];
  if (meta.t === 'recipient')
    return [
      {
        id: 'revoke',
        fixKind: 'revoke_recipient',
        label: 'Revoke access',
        title: `Revoke ${short(meta.recipient)}'s access to ${short(meta.share)}?`,
        hint: 'The recipient loses this share immediately.',
        fixes: [recipientFix(meta)],
        variant: 'destructive',
      },
    ];
  if (meta.t === 'group') {
    const out: ActionItem[] = [
      {
        id: 'revoke',
        label: 'Revoke access',
        title: `Revoke ${meta.privileges.join(', ')} on ${meta.tableName}?`,
        hint: `Removes the group's grant on ${meta.tableName}.`,
        fixes: [groupFix(meta)],
        variant: 'destructive',
      },
    ];
    if (meta.privileges.includes('MODIFY') && meta.privileges.includes('SELECT'))
      out.unshift({
        id: 'downgrade',
        fixKind: 'downgrade_group',
        label: 'Make read-only',
        title: `Revoke MODIFY on ${meta.tableName}, keep SELECT?`,
        hint: 'The group can still read but no longer change the table.',
        fixes: [groupFix(meta, ['MODIFY'])],
        variant: 'outline',
      });
    return out;
  }
  // share_table
  if (!meta.restorable) return [];
  const out: ActionItem[] = [];
  if (meta.history)
    out.push({
      id: 'stop_history',
      fixKind: 'stop_history',
      label: 'Stop sharing history',
      title: `Share ${tname(meta.table)} as a snapshot only?`,
      hint: 'Recipients keep current data but lose time travel and the change feed.',
      fixes: [stopHistoryFix(meta)],
      preflight: snapshotPreflight([meta.table]),
      variant: 'outline',
    });
  if (meta.partitionColumns.length)
    out.push({
      id: 'narrow',
      fixKind: 'narrow_rows',
      label: meta.partition ? 'Change row scope' : 'Narrow rows',
      title: `Limit which rows of ${tname(meta.table)} leave?`,
      hint: `Re-shares with a ${meta.partitionColumns[0]} filter.`,
      picker: narrowPicker(meta),
      variant: 'outline',
    });
  out.push({
    id: 'remove',
    fixKind: 'remove_table',
    label: 'Remove from share',
    title: `Remove ${tname(meta.table)} from ${short(meta.share)}?`,
    hint: 'The table stops leaving through this share.',
    fixes: [removeFix(meta)],
    variant: 'destructive',
  });
  return out;
}

type E = { kind: string; from: string; to: string; meta?: EdgeMeta };

export function nodeActions(nodeKey: string, edges: E[]): ActionItem[] {
  const kind = nodeKey.split(':')[0];
  const metas = <T extends EdgeMeta['t']>(t: T, f: (e: E) => boolean) =>
    edges.filter((e) => e.meta?.t === t && f(e)).map((e) => e.meta as Extract<EdgeMeta, { t: T }>);
  const out: ActionItem[] = [];

  if (kind === 'recipient') {
    const fixes = metas('recipient', (e) => e.to === nodeKey).map(recipientFix);
    if (fixes.length)
      out.push({ id: 'revoke_all', fixKind: 'revoke_recipient', label: 'Revoke all access', title: 'Cut this recipient off from every share?', hint: `${fixes.length} share grant(s)`, fixes, variant: 'destructive' });
  }
  if (kind === 'share') {
    const tables = metas('share_table', (e) => e.to === nodeKey).filter((m) => m.restorable);
    const histTables = tables.filter((m) => m.history);
    if (histTables.length)
      out.push({
        id: 'stop_history',
        fixKind: 'stop_history',
        label: 'Stop sharing history',
        title: 'Share every table here as a snapshot only?',
        hint: `${histTables.length} table(s) re-shared without history`,
        fixes: histTables.map(stopHistoryFix),
        preflight: snapshotPreflight(histTables.map((m) => m.table)),
        variant: 'outline',
      });
    const narrow = tables.find((m) => m.partitionColumns.length);
    if (narrow)
      out.push({ id: 'narrow', fixKind: 'narrow_rows', label: narrow.partition ? 'Change row scope' : 'Narrow rows', title: `Limit which rows of ${tname(narrow.table)} leave?`, hint: `Re-shares with a ${narrow.partitionColumns[0]} filter.`, picker: narrowPicker(narrow), variant: 'outline' });
    const recips = metas('recipient', (e) => e.from === nodeKey).map(recipientFix);
    if (recips.length)
      out.push({ id: 'revoke_all', fixKind: 'revoke_recipient', label: 'Revoke all recipients', title: 'Stop this share reaching anyone?', hint: `${recips.length} recipient grant(s); the share itself stays`, fixes: recips, variant: 'destructive' });
  }
  if (kind === 'table') {
    const fixes = metas('share_table', (e) => e.from === nodeKey).filter((m) => m.restorable).map(removeFix);
    if (fixes.length)
      out.push({ id: 'remove', fixKind: 'remove_table', label: 'Stop sharing this table', title: 'Remove this table from every share?', hint: `${fixes.length} share(s); the table stays inside`, fixes, variant: 'destructive' });
  }
  if (kind === 'group') {
    const grants = metas('group', (e) => e.to === nodeKey);
    const writes = grants.filter((m) => m.privileges.includes('MODIFY') && m.privileges.includes('SELECT'));
    if (writes.length)
      out.push({ id: 'downgrade', fixKind: 'downgrade_group', label: 'Make read-only', title: 'Revoke MODIFY everywhere, keep SELECT?', hint: `${writes.length} table(s)`, fixes: writes.map((m) => groupFix(m, ['MODIFY'])), variant: 'outline' });
    const bySchema = new Map<string, GroupMeta[]>();
    for (const m of grants) {
      const sc = m.table.split('.').slice(0, 2).join('.');
      bySchema.set(sc, [...(bySchema.get(sc) ?? []), m]);
    }
    if (bySchema.size > 1)
      for (const [sc, ms] of bySchema)
        out.push({ id: `revoke_schema_${sc}`, label: `Revoke in ${sc.split('.')[1]}`, title: `Remove this group's grants across ${sc}?`, hint: `${ms.length} table grant(s)`, fixes: ms.map((m) => groupFix(m)), variant: 'outline' });
    if (grants.length)
      out.push({ id: 'revoke_all', label: 'Revoke all grants', title: 'Remove every table grant from this group?', hint: `${grants.length} table grant(s)`, fixes: grants.map((m) => groupFix(m)), variant: 'destructive' });
  }
  return out;
}
