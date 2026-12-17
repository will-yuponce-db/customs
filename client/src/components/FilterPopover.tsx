import type { ComponentType } from 'react';
import { useMemo, useState } from 'react';
import { Button, Checkbox, Input, Popover, PopoverContent, PopoverTrigger } from '@databricks/appkit-ui/react';
import { ChevronDown } from 'lucide-react';

const MAX_ROWS = 300;

export type FilterItem = {
  key: string;
  label: string;
  /** 0 = top level (e.g. a catalog), 1 = nested (e.g. a schema inside it). */
  depth: 0 | 1;
  icon?: ComponentType<{ className?: string }>;
  checked: boolean | 'indeterminate';
  /** Small right-aligned text, e.g. a table count. */
  hint?: string;
  disabled?: boolean;
  onToggle: () => void;
};

/**
 * A compact show/hide filter: one button with a "shown / total" count that opens a checklist with
 * All on / All off. It never wraps or scrolls the page, however many items there are.
 */
export function FilterPopover({
  label,
  icon: Icon,
  shown,
  total,
  items,
  onAllOn,
  onAllOff,
  note,
}: {
  label: string;
  icon?: ComponentType<{ className?: string }>;
  shown: number;
  total: number;
  items: FilterItem[];
  onAllOn: () => void;
  onAllOff: () => void;
  /** A caution shown under the header, e.g. a large load. */
  note?: string;
}) {
  const partial = shown < total;
  const [q, setQ] = useState('');
  // Search keeps a nested item when it or its parent matches, and a parent when any child matches.
  const matched = useMemo(() => {
    const needle = q.trim().toLowerCase();
    if (!needle) return items;
    const out: FilterItem[] = [];
    let parent: FilterItem | null = null;
    let parentHit = false;
    let parentAdded = false;
    for (const it of items) {
      const hit = it.label.toLowerCase().includes(needle);
      if (it.depth === 0) {
        parent = it;
        parentHit = hit;
        parentAdded = hit;
        if (hit) out.push(it);
      } else if (hit || parentHit) {
        if (parent && !parentAdded) {
          out.push(parent);
          parentAdded = true;
        }
        out.push(it);
      }
    }
    return out;
  }, [items, q]);
  // Rendering tens of thousands of rows would freeze the page; search narrows the rest.
  const visible = matched.slice(0, MAX_ROWS);
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm" aria-label={`${label}: ${shown} of ${total} shown`}>
          {Icon && <Icon className="h-4 w-4 mr-1.5" />}
          {label}
          <span className={`ml-2 rounded-full px-1.5 text-[11px] tabular-nums ${partial ? 'bg-amber-500/15 text-amber-600 dark:text-amber-400' : 'bg-muted text-muted-foreground'}`}>
            {shown}/{total}
          </span>
          <ChevronDown className="h-4 w-4 ml-1 opacity-60" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-96 p-0">
        <div className="flex items-center justify-between border-b px-3 py-2">
          <span className="text-sm font-medium">{label}</span>
          <span className="flex gap-1">
            <Button variant="ghost" size="sm" disabled={shown === total} onClick={onAllOn}>
              All on
            </Button>
            <Button variant="ghost" size="sm" disabled={shown === 0} onClick={onAllOff}>
              All off
            </Button>
          </span>
        </div>
        {items.length > 8 && (
          <div className="border-b px-3 py-2">
            <Input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder={`Search ${items.length.toLocaleString('en-US')} ${label.toLowerCase()}`}
              aria-label={`Search ${label}`}
              className="h-8 text-sm"
            />
          </div>
        )}
        {q && matched.some((it) => it.depth === 0 && it.checked !== true) && (
          <div className="border-b px-3 py-1.5">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => matched.filter((it) => it.depth === 0 && it.checked !== true).forEach((it) => it.onToggle())}
            >
              Turn on the {matched.filter((it) => it.depth === 0).length.toLocaleString('en-US')} matches
            </Button>
          </div>
        )}
        {note && <p className="border-b bg-amber-500/10 px-3 py-2 text-xs text-foreground">{note}</p>}
        {items.length === 0 && <p className="px-3 py-3 text-sm text-muted-foreground">Nothing you can see yet.</p>}
        <ul className="max-h-80 overflow-y-auto py-1" role="group" aria-label={`${label} shown in the graph`}>
          {visible.map((it) => {
            const ItemIcon = it.icon;
            return (
              <li key={it.key}>
                <label
                  className={`flex cursor-pointer items-center gap-2 px-3 py-1.5 text-sm hover:bg-muted ${it.depth === 1 ? 'pl-8' : ''} ${it.disabled ? 'opacity-50' : ''}`}
                >
                  <Checkbox checked={it.checked} disabled={it.disabled} onCheckedChange={() => it.onToggle()} aria-label={it.label} />
                  {ItemIcon && <ItemIcon className="h-3.5 w-3.5 text-muted-foreground" />}
                  <span className={`truncate font-mono text-xs ${it.depth === 0 ? 'font-semibold' : ''}`}>{it.label}</span>
                  {it.hint && <span className="ml-auto shrink-0 pl-2 text-[11px] tabular-nums text-muted-foreground">{it.hint}</span>}
                </label>
              </li>
            );
          })}
        </ul>
        {matched.length > visible.length && (
          <p className="border-t px-3 py-2 text-xs text-muted-foreground">
            Showing {visible.length.toLocaleString('en-US')} of {matched.length.toLocaleString('en-US')}. Search to find the rest.
          </p>
        )}
        {q && matched.length === 0 && <p className="px-3 py-3 text-sm text-muted-foreground">No matches.</p>}
      </PopoverContent>
    </Popover>
  );
}
