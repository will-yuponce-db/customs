-- @param catalogs STRING = test_frm_catalog,pspd_demo_analytics
-- @param prefix STRING = pspd_demo_
-- @param nonce STRING
-- What can be loaded, without loading it: the catalogs in scope (an empty :catalogs means every catalog the
-- viewer can see) and the shares in scope (named :prefix*, every share when empty), each share with its table
-- count and the schemas it draws from. Schemas load per catalog only when picked (schema_inventory).
SELECT 'catalog' AS kind, catalog_name, '' AS share_name, 0 AS n_tables, '' AS share_schemas
FROM system.information_schema.catalogs
WHERE (:catalogs = '' OR array_contains(split(:catalogs, ','), catalog_name))
  AND catalog_name NOT IN ('system', 'samples', '__databricks_internal') AND length(:nonce) >= 0
UNION ALL
SELECT 'share', '', s.share_name, count(u.table_name),
       concat_ws(',', array_sort(collect_set(concat(u.catalog_name, '.', u.schema_name))))
FROM system.information_schema.shares s
LEFT JOIN system.information_schema.table_share_usage u ON u.share_name = s.share_name
WHERE startswith(s.share_name, :prefix)
GROUP BY ALL
ORDER BY kind, catalog_name, share_name
