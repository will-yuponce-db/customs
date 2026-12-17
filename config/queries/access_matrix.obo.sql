-- @param shares STRING = pspd_demo_field_office_ny
-- @param nonce STRING
-- Outside the boundary: every recipient grant on the picked shares. Token activation links are never selected.
WITH tok AS (
  SELECT recipient_name, max(expiration_time) AS token_expires
  FROM system.information_schema.recipient_tokens GROUP BY recipient_name
)
SELECT p.share_name, p.recipient_name, p.privilege_type, p.grantor,
       CASE r.authentication_type
         WHEN 'DATABRICKS' THEN 'Databricks-to-Databricks'
         WHEN 'OIDC_FEDERATION' THEN 'Open sharing, OIDC federation'
         WHEN 'TOKEN' THEN 'Open sharing, bearer token'
         ELSE coalesce(r.authentication_type, 'Unknown') END AS auth_method,
       CASE WHEN r.authentication_type = 'TOKEN' THEN 'Expires ' || coalesce(date_format(t.token_expires, 'yyyy-MM-dd'), 'never')
            WHEN r.authentication_type = 'OIDC_FEDERATION' THEN 'Short-lived IdP tokens'
            WHEN r.authentication_type = 'DATABRICKS' THEN 'No credential to manage'
            ELSE '' END AS credential,
       coalesce(r.comment, '') AS recipient_note,
       CASE WHEN r.authentication_type = 'TOKEN' THEN coalesce(cast(t.token_expires AS STRING), '') ELSE '' END AS token_expires,
       sh.share_owner
FROM system.information_schema.share_recipient_privileges p
JOIN system.information_schema.shares sh ON sh.share_name = p.share_name
LEFT JOIN system.information_schema.recipients r ON r.recipient_name = p.recipient_name
LEFT JOIN tok t ON t.recipient_name = p.recipient_name
WHERE array_contains(split(:shares, ','), p.share_name) AND length(:nonce) >= 0
ORDER BY p.share_name, p.recipient_name
