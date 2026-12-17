import { useEffect, useState } from 'react';

export type ShareItem = {
  share_name: string;
  recipient_sees_as: string;
  shared_object: string;
  history_sharing: string;
  cdf_shared: string;
  partitions: string;
  added_by: string;
  added_at: string;
};

export type ShareItemsResponse = {
  items: ShareItem[];
  errors: { share_name: string; error: string }[];
};

export type AppGovernance = {
  app_name: string;
  viewer: { email: string; user: string };
  service_principal_client_id: string;
  service_principal_name?: string;
  query_identity: string;
  user_api_scopes?: string[];
  resources?: { name: string; type: string; detail: string }[];
  permissions?: { principal: string; principal_type: string; levels: string[] }[];
  app_config_error?: string;
  permissions_error?: string;
};

type FetchState<T> = { data: T | null; loading: boolean; error: string | null };

/** Small fetch hook for the two non-SQL routes (share settings, app governance). */
/** Fetches JSON from `url`; a null url means "not yet" (lazy loading) and returns an idle state. */
/** With a `body`, POSTs it as JSON; the request repeats only when the url or the body's content changes. */
export function useJson<T>(url: string | null, body?: unknown): FetchState<T> {
  const payload = body === undefined ? null : JSON.stringify(body);
  const key = url === null ? null : `${url}|${payload ?? ''}`;
  const [state, setState] = useState<FetchState<T>>({ data: null, loading: key !== null, error: null });
  const [prevKey, setPrevKey] = useState(key);
  if (key !== prevKey) {
    setPrevKey(key);
    setState((s) => ({ ...s, loading: key !== null }));
  }
  useEffect(() => {
    if (url === null) return;
    let cancelled = false;
    fetch(url, payload === null ? undefined : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: payload })
      .then(async (r) => {
        const body: unknown = await r.json();
        if (!r.ok) {
          const msg =
            typeof body === 'object' && body !== null && 'error' in body ? String(body.error) : `HTTP ${r.status}`;
          throw new Error(msg);
        }
        return body as T;
      })
      .then((data) => {
        if (!cancelled) setState({ data, loading: false, error: null });
      })
      .catch((e: unknown) => {
        if (!cancelled) setState({ data: null, loading: false, error: e instanceof Error ? e.message : String(e) });
      });
    return () => {
      cancelled = true;
    };
  }, [url, payload]);
  return state;
}

export const num = (v: number | string | null | undefined): number => Number(v ?? 0);
export const fmtInt = (v: number | string | null | undefined): string => num(v).toLocaleString('en-US');
export const truthy = (v: boolean | string | null | undefined): boolean => v === true || v === 'true';

export function fmtTime(v: string | null | undefined): string {
  if (!v) return '';
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return v;
  return d.toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });
}

/** Shorten a pspd_demo_ share name for display. */
export const shortShare = (s: string): string => s.replace(/^pspd_demo_/, '');
