import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
} from '@databricks/appkit-ui/react';
import { ShieldCheck, TriangleAlert } from 'lucide-react';

import type { PostureSettings, RiskSetting, Rule } from '../lib/posture';
import { RULES, defaultSettings } from '../lib/posture';

/**
 * Settings for the posture rules behind the graph's badges: severity per risk (warn / info / off),
 * thresholds, and which controls to credit. Changes apply live and are saved in this browser.
 */
export function PostureSettingsDialog({
  open,
  onOpenChange,
  settings,
  onChange,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  settings: PostureSettings;
  onChange: (s: PostureSettings) => void;
}) {
  const set = (id: string, patch: Partial<PostureSettings['rules'][string]>) =>
    onChange({ ...settings, rules: { ...settings.rules, [id]: { ...settings.rules[id], ...patch } } });
  const setParam = (id: string, key: string, value: number | string) =>
    set(id, { params: { ...settings.rules[id].params, [key]: value } });

  const row = (r: Rule) => {
    const cur = settings.rules[r.id];
    return (
      <li key={r.id} className="grid grid-cols-[1fr_auto] items-start gap-x-4 gap-y-1 py-2.5 border-b last:border-b-0">
        <div className="min-w-0">
          <div className="text-sm font-medium text-foreground">{r.title}</div>
          <div className="text-xs text-muted-foreground">{r.description}</div>
          {r.params && cur.setting !== 'off' && (
            <div className="mt-1.5 flex flex-wrap gap-3">
              {r.params.map((p) => (
                <label key={p.key} className="flex items-center gap-2 text-xs text-muted-foreground">
                  {p.label}
                  <Input
                    className={`h-7 text-xs ${p.type === 'number' ? 'w-20' : 'w-56 font-mono'}`}
                    type={p.type === 'number' ? 'number' : 'text'}
                    min={p.type === 'number' ? 0 : undefined}
                    value={String(cur.params[p.key] ?? p.default)}
                    placeholder={p.hint}
                    onChange={(e) => setParam(r.id, p.key, p.type === 'number' ? Number(e.target.value) : e.target.value)}
                  />
                </label>
              ))}
            </div>
          )}
        </div>
        {r.kind === 'risk' ? (
          <Select value={cur.setting} onValueChange={(v: string) => set(r.id, { setting: v as RiskSetting })}>
            <SelectTrigger className="h-8 w-28 text-xs" aria-label={`Severity for ${r.title}`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="warn">Warn</SelectItem>
              <SelectItem value="info">Info</SelectItem>
              <SelectItem value="off">Off</SelectItem>
            </SelectContent>
          </Select>
        ) : (
          <Switch
            checked={cur.setting === 'on'}
            onCheckedChange={(v: boolean) => set(r.id, { setting: v ? 'on' : 'off' })}
            aria-label={`Show ${r.title}`}
          />
        )}
      </li>
    );
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Posture rules</DialogTitle>
          <DialogDescription>
            These rules decide the badges on the graph. Changes apply immediately and are saved in this browser only.
          </DialogDescription>
        </DialogHeader>
        <section className="space-y-1">
          <h3 className="flex items-center gap-1.5 text-sm font-semibold" style={{ color: '#f59e0b' }}>
            <TriangleAlert className="h-4 w-4" /> Risks
          </h3>
          <ul>{RULES.filter((r) => r.kind === 'risk').map(row)}</ul>
        </section>
        <section className="space-y-1">
          <h3 className="flex items-center gap-1.5 text-sm font-semibold" style={{ color: '#10b981' }}>
            <ShieldCheck className="h-4 w-4" /> Controls in place
          </h3>
          <ul>{RULES.filter((r) => r.kind === 'control').map(row)}</ul>
        </section>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onChange(defaultSettings())}>
            Reset to defaults
          </Button>
          <Button onClick={() => onOpenChange(false)}>Done</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
