-- @param shares STRING = pspd_demo_field_office_ny
-- @param full STRING = pspd_demo_analytics
-- @param schemas STRING = test_frm_catalog.pspd_sharing_demo
-- @param nonce STRING
-- What leaves the boundary: each shared table in the picked shares and schemas, its alias and row scope.
-- Columns come separately from /api/table-columns (the Unity Catalog API, only for these tables): the
-- information_schema.columns view scans whole catalogs and takes minutes on a large metastore.
SELECT u.share_name,
       u.catalog_name, u.schema_name, u.table_name,
       concat_ws('.', u.catalog_name, u.schema_name, u.table_name) AS source_table,
       concat_ws('.', u.shared_as_schema, u.shared_as_table) AS recipient_sees_as,
       CASE WHEN coalesce(u.partition_spec, '') = '' THEN 'All rows'
            ELSE 'Only ' || concat_ws(' and ', transform(from_json(u.partition_spec, 'struct<partitions:array<struct<values:array<struct<name:string,value:string,op:string>>>>>').partitions[0].values, v -> v.name || ' = ' || v.value))
       END AS row_scope,
       coalesce(u.comment, '') AS note
FROM system.information_schema.table_share_usage u
WHERE array_contains(split(:shares, ','), u.share_name)
  -- Whole catalogs go by name (:full), partly picked ones by schema (:schemas), so even a pick of every
  -- schema on the metastore stays a short parameter.
  AND (array_contains(split(:full, ','), u.catalog_name)
       OR array_contains(split(:schemas, ','), concat(u.catalog_name, '.', u.schema_name)))
  AND length(:nonce) >= 0
ORDER BY u.share_name, source_table
