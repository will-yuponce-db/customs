-- @param catalogs STRING = test_frm_catalog
-- @param full STRING = pspd_demo_analytics
-- @param schemas STRING = test_frm_catalog.pspd_sharing_demo
-- Governance policies on tables in the picked schemas: row filters and column masks, the table each protects,
-- and the entitlement table each policy function reads (parsed from the function body).
WITH p AS (
  SELECT 'Row filter' AS kind, filter_name AS policy_fqn, table_catalog, table_schema, table_name, target_columns AS on_column
  FROM system.information_schema.row_filters
  WHERE array_contains(split(:catalogs, ','), table_catalog)
  UNION ALL
  SELECT 'Column mask', mask_name, table_catalog, table_schema, table_name, column_name
  FROM system.information_schema.column_masks
  WHERE array_contains(split(:catalogs, ','), table_catalog)
)
SELECT p.kind, element_at(split(p.policy_fqn, '\\.'), -1) AS policy, p.policy_fqn,
       p.table_catalog, p.table_schema, p.table_name,
       concat_ws('.', p.table_catalog, p.table_schema, p.table_name) AS table_fqn,
       p.on_column,
       coalesce(regexp_extract(r.routine_definition, '([A-Za-z0-9_]+\\.[A-Za-z0-9_]+\\.[A-Za-z0-9_]+)', 1), '') AS reads_table
FROM p
LEFT JOIN system.information_schema.routines r
  ON r.routine_catalog = p.table_catalog AND r.routine_schema = p.table_schema
 AND r.routine_name = element_at(split(p.policy_fqn, '\\.'), -1)
WHERE array_contains(split(:full, ','), p.table_catalog)
   OR array_contains(split(:schemas, ','), concat(p.table_catalog, '.', p.table_schema))
ORDER BY table_fqn, p.kind
