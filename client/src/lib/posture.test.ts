import { describe, expect, it } from 'vitest';
import type { PostureCtx, PostureSettings } from './posture';
import { byTarget, defaultSettings, evaluate, loadSettings, saveSettings } from './posture';

const NY = 'test_frm_catalog.pspd_sharing_demo.entry_exit_events';
const PDC = 'test_frm_catalog.pspd_sharing_demo.port_daily_counts';
const AP = 'test_frm_catalog.pspd_sharing_demo.access_policy';
const INTERNAL = 'test_frm_catalog.pspd_sharing_demo.entry_exit_events_internal';

const ctx: PostureCtx = {
  now: new Date('2026-12-16T00:00:00Z'),
  objects: [
    { share_name: 'pspd_demo_field_office_ny', source_table: NY, recipient_sees_as: 'field_office.entry_exit_events', row_scope: 'Only field_office = NEW YORK', columns_exposed: 'event_id, traveler_key, field_office' },
    { share_name: 'pspd_demo_open_all', source_table: NY, recipient_sees_as: 'open.entry_exit_events', row_scope: 'All rows', columns_exposed: 'event_id, traveler_key, field_office' },
    { share_name: 'pspd_demo_research_partner', source_table: PDC, recipient_sees_as: 'public.port_daily_counts', row_scope: 'All rows', columns_exposed: 'port_code, n' },
  ],
  access: [
    { share_name: 'pspd_demo_field_office_ny', recipient_name: 'pspd_demo_ny', auth_method: 'Open sharing, bearer token', token_expires: '2027-03-15 20:11:09.827' },
    { share_name: 'pspd_demo_research_partner', recipient_name: 'pspd_demo_ny', auth_method: 'Open sharing, bearer token', token_expires: '2027-03-15 20:11:09.827' },
    { share_name: 'pspd_demo_research_partner', recipient_name: 'pspd_demo_fed', auth_method: 'Open sharing, OIDC federation', token_expires: '' },
  ],
  grants: [
    { table_fqn: NY, grantee: 'pspd_demo_data_stewards', privileges: 'MODIFY, SELECT' },
    { table_fqn: AP, grantee: 'pspd_demo_data_stewards', privileges: 'SELECT' },
  ],
  policies: [
    { table_fqn: INTERNAL, kind: 'Row filter' },
    { table_fqn: INTERNAL, kind: 'Column mask' },
  ],
  items: [
    { share_name: 'pspd_demo_field_office_ny', recipient_sees_as: 'field_office.entry_exit_events', history_sharing: 'ENABLED', cdf_shared: 'true' },
    { share_name: 'pspd_demo_open_all', recipient_sees_as: 'open.entry_exit_events', history_sharing: 'ENABLED', cdf_shared: 'false' },
    { share_name: 'pspd_demo_research_partner', recipient_sees_as: 'public.port_daily_counts', history_sharing: 'DISABLED', cdf_shared: 'false' },
  ],
};

const ids = (s: PostureSettings, target: string) => (byTarget(evaluate(ctx, s)).get(target) ?? []).map((f) => f.ruleId);

describe('posture rules', () => {
  const d = defaultSettings();

  it('flags bearer tokens, broad recipients, and credits federation', () => {
    expect(ids(d, 'recipient:pspd_demo_ny')).toEqual(expect.arrayContaining(['bearer_token', 'broad_recipient']));
    expect(ids(d, 'recipient:pspd_demo_fed')).toEqual(['federated_auth']);
  });

  it('token lifetime respects the threshold', () => {
    // 2026-12-16 -> 2027-03-15 is 90 days: not over the default 90.
    expect(ids(d, 'recipient:pspd_demo_ny')).not.toContain('token_lifetime');
    const strict = defaultSettings();
    strict.rules.token_lifetime.params.days = 30;
    const f = evaluate(ctx, strict).find((x) => x.ruleId === 'token_lifetime');
    expect(f?.short).toBe('Token valid 90d');
  });

  it('history and change feed are per share; snapshot only is a control', () => {
    expect(ids(d, 'share:pspd_demo_field_office_ny')).toEqual(expect.arrayContaining(['history_shared', 'cdf_shared', 'row_scoped']));
    expect(ids(d, 'share:pspd_demo_open_all')).not.toContain('cdf_shared');
    expect(ids(d, 'share:pspd_demo_research_partner')).toContain('snapshot_only');
  });

  it('sensitive columns use the configured list, and unfiltered only fires for all-rows shares', () => {
    expect(ids(d, `table:${NY}`)).toContain('sensitive_columns');
    expect(ids(d, 'share:pspd_demo_open_all')).toContain('unfiltered_sensitive');
    expect(ids(d, 'share:pspd_demo_field_office_ny')).not.toContain('unfiltered_sensitive');
    const none = defaultSettings();
    none.rules.sensitive_columns.params.columns = 'ssn';
    none.rules.unfiltered_sensitive.params.columns = 'ssn';
    expect(ids(none, `table:${NY}`)).not.toContain('sensitive_columns');
    expect(ids(none, 'share:pspd_demo_open_all')).not.toContain('unfiltered_sensitive');
  });

  it('MODIFY on a shared table is info by default; controls cover internal tables', () => {
    const f = evaluate(ctx, d).find((x) => x.ruleId === 'modify_on_shared');
    expect(f?.target).toBe('group:pspd_demo_data_stewards');
    expect(f?.severity).toBe('info');
    expect(ids(d, `table:${INTERNAL}`)).toEqual(expect.arrayContaining(['row_filter_mask', 'never_shared']));
    expect(evaluate(ctx, d).find((x) => x.target === `table:${INTERNAL}` && x.ruleId === 'row_filter_mask')?.short).toBe('Row filter + mask');
  });

  it('settings: off removes findings, warn/info changes severity, worst sorts first', () => {
    const s = defaultSettings();
    s.rules.history_shared.setting = 'off';
    s.rules.bearer_token.setting = 'info';
    expect(ids(s, 'share:pspd_demo_field_office_ny')).not.toContain('history_shared');
    const ny = byTarget(evaluate(ctx, s)).get('recipient:pspd_demo_ny') ?? [];
    expect(ny.find((f) => f.ruleId === 'bearer_token')?.severity).toBe('info');
    const share = byTarget(evaluate(ctx, d)).get('share:pspd_demo_field_office_ny') ?? [];
    expect(share[0].severity).toBe('warn');
    expect(share[share.length - 1].severity).toBe('good');
  });

  it('settings round-trip through storage and survive junk', () => {
    const mem = new Map<string, string>();
    const store = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v) };
    const s = defaultSettings();
    s.rules.cdf_shared.setting = 'off';
    s.rules.token_lifetime.params.days = 45;
    saveSettings(s, store);
    const back = loadSettings(store);
    expect(back.rules.cdf_shared.setting).toBe('off');
    expect(back.rules.token_lifetime.params.days).toBe(45);
    mem.set('customs.posture.v1', '{"version":1,"rules":{"cdf_shared":{"setting":"bogus","params":{}}}}');
    expect(loadSettings(store).rules.cdf_shared.setting).toBe('warn');
    mem.set('customs.posture.v1', 'not json');
    expect(loadSettings(store).rules.history_shared.setting).toBe('warn');
  });
});
