import { useEffect, useState } from 'react';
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
} from '@databricks/appkit-ui/react';
import { Ban, Undo2 } from 'lucide-react';

import type { Fix, LogEntry, PickFix } from '../lib/remediation';
import { previewSql, runFix } from '../lib/remediation';

/**
 * A remediation button. It confirms with the exact SQL (every step of every fix), optionally asks the
 * user to pick a value first, then runs as the signed-in user. Compound fixes roll back on failure.
 */
export function FixButton({
  label,
  title,
  fixes = [],
  picker,
  preflight,
  variant = 'destructive',
  onApplied,
}: {
  label: string;
  title: string;
  fixes?: Fix[];
  picker?: PickFix;
  /** Runs when the dialog opens; a returned message blocks the action and explains why. */
  preflight?: () => Promise<string | null>;
  variant?: 'destructive' | 'outline';
  onApplied: (entries: LogEntry[], error: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [opts, setOpts] = useState<{ options: string[]; note?: string } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [choice, setChoice] = useState('');
  const [blocked, setBlocked] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    if (!open || !preflight) return;
    let cancelled = false;
    preflight()
      .then((msg) => {
        if (!cancelled) setBlocked(msg);
      })
      .catch((e: unknown) => {
        if (!cancelled) setBlocked(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!cancelled) setChecking(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, preflight]);

  useEffect(() => {
    if (!open || !picker) return;
    let cancelled = false;
    picker
      .load()
      .then((o) => {
        if (cancelled) return;
        setOpts(o);
        setChoice(o.options[0] ?? '');
      })
      .catch((e: unknown) => {
        if (!cancelled) setLoadError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      cancelled = true;
    };
  }, [open, picker]);

  if (fixes.length === 0 && !picker) return null;
  const planned: Fix[] = picker ? (choice ? [picker.build(choice)] : []) : fixes;

  const openDialog = () => {
    setOpts(null);
    setLoadError(null);
    setChoice('');
    setBlocked(null);
    setChecking(!!preflight);
    setOpen(true);
  };

  const apply = async () => {
    setBusy(true);
    const done: LogEntry[] = [];
    let error: string | null = null;
    for (const f of planned) {
      const r = await runFix(f);
      if (!r.ok) {
        error = r.rolledBack
          ? `${r.error} (the steps already applied were rolled back)`
          : `${r.error} (rollback incomplete: check the share)`;
        break;
      }
      done.push(r.entry);
    }
    setBusy(false);
    setOpen(false);
    onApplied(done, error);
  };

  return (
    <>
      <Button variant={variant} size="sm" onClick={openDialog}>
        {variant === 'destructive' && <Ban className="h-4 w-4 mr-1" />}
        {label}
      </Button>
      <AlertDialog open={open} onOpenChange={(v: boolean) => !busy && setOpen(v)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{title}</AlertDialogTitle>
            <AlertDialogDescription>
              This runs in Unity Catalog as you, takes effect immediately, and is recorded in the audit log under your
              name. You can undo it from the remediation log.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {picker && (
            <label className="block space-y-1 text-sm">
              <span className="text-muted-foreground">{picker.prompt}</span>
              {loadError ? (
                <p className="text-destructive">{loadError}</p>
              ) : !opts ? (
                <p className="text-muted-foreground">Loading values...</p>
              ) : opts.options.length === 0 ? (
                <p className="text-muted-foreground">{opts.note ?? 'Nothing to choose from.'}</p>
              ) : (
                <select
                  className="w-full rounded-md border bg-background px-2 py-1.5 font-mono text-sm"
                  value={choice}
                  onChange={(e) => setChoice(e.target.value)}
                >
                  {opts.options.map((o) => (
                    <option key={o} value={o}>
                      {o}
                    </option>
                  ))}
                </select>
              )}
            </label>
          )}
          {checking && <p className="text-sm text-muted-foreground">Checking the table...</p>}
          {blocked && (
            <p className="rounded-md border border-amber-500/50 bg-amber-500/10 p-3 text-sm text-foreground">{blocked}</p>
          )}
          {planned.length > 0 && !blocked && (
            <pre className="max-h-56 overflow-auto rounded-md bg-muted p-3 text-xs font-mono whitespace-pre-wrap break-all">
              {planned.flatMap((f) => f.steps.map((s) => previewSql(s.run))).join(';\n')}
            </pre>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy || checking || !!blocked || planned.length === 0}
              onClick={(e: React.MouseEvent) => {
                e.preventDefault();
                void apply();
              }}
            >
              {busy ? 'Running...' : 'Run it'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

export function RemediationLog({
  entries,
  onUndo,
}: {
  entries: LogEntry[];
  onUndo: (entry: LogEntry) => Promise<void>;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  if (entries.length === 0) return null;
  return (
    <div className="rounded-lg border bg-card px-4 py-3 space-y-2">
      <div className="text-sm font-medium text-foreground">Remediation log (this session)</div>
      <ul className="space-y-2">
        {entries.map((e) => (
          <li key={e.id} className="flex flex-wrap items-start justify-between gap-2 text-sm">
            <div className="min-w-0">
              <div className={e.undone ? 'text-muted-foreground line-through' : 'text-foreground'}>
                {e.at} &middot; {e.label}
              </div>
              {e.statements.map((st) => (
                <code key={`${e.id}:${st}`} className="block text-xs text-muted-foreground break-all">
                  {st}
                </code>
              ))}
            </div>
            {!e.undone && (
              <Button
                variant="outline"
                size="sm"
                disabled={busy !== null}
                onClick={() => {
                  setBusy(e.id);
                  void onUndo(e).finally(() => setBusy(null));
                }}
              >
                <Undo2 className="h-4 w-4 mr-1" /> {busy === e.id ? 'Undoing...' : 'Undo'}
              </Button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
