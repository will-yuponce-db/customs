// Remediation request shapes, SQL preview, and the POST helper (shared by the graph and its UI).

/** Mirrors the server's RemediateBody. The server re-validates everything; this is only the request shape. */
export type Action =
  | { action: 'revoke_recipient' | 'grant_recipient'; share: string; recipient: string }
  | { action: 'revoke_group' | 'grant_group'; table: string; group: string; privileges: string[] }
  | { action: 'remove_table'; share: string; alias: string }
  | {
      action: 'add_table';
      share: string;
      table: string;
      alias: string;
      history: boolean;
      partition: { column: string; value: string } | null;
    };

/** One statement and its exact inverse. */
export type Step = { run: Action; undo: Action };

/**
 * One remediation. Compound fixes (e.g. stop sharing history = remove + re-add) are a sequence of steps;
 * if a later step fails, the steps already applied are rolled back in reverse order.
 */
export type Fix = { id: string; label: string; steps: Step[] };

/** A fix whose final shape depends on a value the user picks (e.g. which partition to keep). */
export type PickFix = {
  id: string;
  prompt: string;
  load: () => Promise<{ options: string[]; note?: string }>;
  build: (value: string) => Fix;
};

export type LogEntry = { id: string; label: string; statements: string[]; undo: Action[]; undone?: boolean; at: string };

export const fixOf = (id: string, label: string, run: Action, undo: Action): Fix => ({ id, label, steps: [{ run, undo }] });

/** Run every step of a fix; on failure, undo what already ran so nothing is left half-changed. */
export async function runFix(f: Fix): Promise<{ ok: true; entry: LogEntry } | { ok: false; error: string; rolledBack: boolean }> {
  const done: { step: Step; statement: string }[] = [];
  for (const step of f.steps) {
    const r = await runAction(step.run);
    if (!r.ok) {
      let rolledBack = true;
      for (const d of [...done].reverse()) {
        const u = await runAction(d.step.undo);
        if (!u.ok) rolledBack = false;
      }
      return { ok: false, error: r.error, rolledBack };
    }
    done.push({ step, statement: r.statement });
  }
  return {
    ok: true,
    entry: {
      id: `${f.id}-${Date.now()}`,
      label: f.label,
      statements: done.map((d) => d.statement),
      undo: [...f.steps].reverse().map((st) => st.undo),
      at: new Date().toLocaleTimeString(),
    },
  };
}

export type TableFacts = { column: string | null; values: string[]; deletionVectors: boolean };

/** Partition column and values, and deletion-vector status, of a demo table, read as the signed-in user. */
export async function tableFacts(table: string): Promise<TableFacts> {
  const r = await fetch(`/api/table-facts?table=${encodeURIComponent(table)}`);
  const body = (await r.json()) as Partial<TableFacts> & { error?: string };
  if (!r.ok) throw new Error(body.error ?? `HTTP ${r.status}`);
  return { column: body.column ?? null, values: body.values ?? [], deletionVectors: !!body.deletionVectors };
}

/** Same templates as the server, for the confirm dialog. The server's statement is what actually runs. */
export function previewSql(a: Action): string {
  switch (a.action) {
    case 'revoke_recipient':
      return `REVOKE SELECT ON SHARE ${a.share} FROM RECIPIENT ${a.recipient}`;
    case 'grant_recipient':
      return `GRANT SELECT ON SHARE ${a.share} TO RECIPIENT ${a.recipient}`;
    case 'revoke_group':
      return `REVOKE ${a.privileges.join(', ')} ON TABLE ${a.table} FROM \`${a.group}\``;
    case 'grant_group':
      return `GRANT ${a.privileges.join(', ')} ON TABLE ${a.table} TO \`${a.group}\``;
    case 'remove_table':
      return `ALTER SHARE ${a.share} REMOVE TABLE ${a.alias}`;
    case 'add_table':
      return (
        // Clause order matters: PARTITION must come before AS.
        `ALTER SHARE ${a.share} ADD TABLE ${a.table}` +
        (a.partition ? ` PARTITION (${a.partition.column} = '${a.partition.value}')` : '') +
        ` AS ${a.alias}` +
        (a.history ? ' WITH HISTORY' : ' WITHOUT HISTORY')
      );
  }
}

export async function runAction(a: Action): Promise<{ ok: true; statement: string } | { ok: false; error: string }> {
  const r = await fetch('/api/remediate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(a),
  });
  const body = (await r.json()) as { ok?: boolean; statement?: string; error?: string };
  if (!r.ok || !body.ok) return { ok: false, error: body.error ?? `HTTP ${r.status}` };
  return { ok: true, statement: body.statement ?? previewSql(a) };
}


/** Undo a logged fix: run its inverse statements in order. Returns an error message, or null on success. */
export async function undoEntry(entry: LogEntry): Promise<string | null> {
  for (const a of entry.undo) {
    const r = await runAction(a);
    if (!r.ok) return r.error;
  }
  return null;
}
