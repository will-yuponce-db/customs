-- @param catalogs STRING = test_frm_catalog,pspd_demo_analytics
-- @param nonce STRING
-- Schemas and table counts, only for the catalogs the viewer picked (lazy loading).
SELECT table_catalog AS catalog_name, table_schema AS schema_name, count(*) AS n_tables
FROM system.information_schema.tables
WHERE array_contains(split(:catalogs, ','), table_catalog) AND table_schema <> 'information_schema'
  AND length(:nonce) >= 0
GROUP BY ALL
ORDER BY catalog_name, schema_name
