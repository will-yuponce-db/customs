# Databricks notebook source
# MAGIC %md
# MAGIC # Customs demo setup
# MAGIC Builds (or resets to the baseline) everything the Customs app shows. All of it is generated (no real data) and
# MAGIC `pspd_demo`-scoped:
# MAGIC - schemas and tables in the home catalog and the analytics catalog
# MAGIC - the entitlement table, row filter and column mask
# MAGIC - the account groups and their grants
# MAGIC - the recipients
# MAGIC - the 5 shares, their contents and recipient grants
# MAGIC
# MAGIC The notebook is safe to rerun. Each rerun replaces the share contents with the baseline, which undoes
# MAGIC any remediation done in the app.
# MAGIC Run it with `databricks bundle run setup_demo`. The job runs as whoever deploys the bundle, who needs
# MAGIC CREATE SHARE, CREATE RECIPIENT and ownership of (or MANAGE on) the home catalog.

# COMMAND ----------

dbutils.widgets.text("home_catalog", "test_frm_catalog")
dbutils.widgets.text("analytics_catalog", "pspd_demo_analytics")
dbutils.widgets.text("analytics_storage", "")  # MANAGED LOCATION for the analytics catalog; empty = metastore default

import re

HOME = dbutils.widgets.get("home_catalog").strip()
ANALYTICS = dbutils.widgets.get("analytics_catalog").strip()
STORAGE = dbutils.widgets.get("analytics_storage").strip()
for c in (HOME, ANALYTICS):
    assert re.fullmatch(r"[a-z0-9_]+", c), f"invalid catalog name {c!r}"
S = f"{HOME}.pspd_sharing_demo"

from databricks.sdk import WorkspaceClient

w = WorkspaceClient()


def q(stmt: str):
    print(">>", " ".join(stmt.split())[:140])
    return spark.sql(stmt)


# COMMAND ----------

# MAGIC %md ## 0. Preflight: check permissions before changing anything
# MAGIC Every missing permission is listed at once, so a run either completes or fails before it touches anything.

# COMMAND ----------

SHARE_NAMES = ["pspd_demo_interagency_reporting", "pspd_demo_field_office_ny", "pspd_demo_research_partner",
               "pspd_demo_cargo_reporting", "pspd_demo_risk_research"]
me = w.current_user.me()
ME = me.user_name
MINE = {ME} | {g.display for g in (me.groups or [])}


def privileges(securable_type: str, full_name: str) -> set:
    try:
        r = w.api_client.do("GET", f"/api/2.1/unity-catalog/effective-permissions/{securable_type}/{full_name}",
                            query={"principal": ME})
    except Exception:  # noqa: BLE001
        return set()
    return {p["privilege"] for a in r.get("privilege_assignments", []) for p in a.get("privileges", [])}


def get_or_none(path: str):
    try:
        return w.api_client.do("GET", path)
    except Exception as e:  # noqa: BLE001
        if "does not exist" in str(e) or "NOT_FOUND" in str(e) or "404" in str(e):
            return None
        raise


missing = []
ms = w.metastores.summary()
ms_admin = ms.owner in MINE
ms_priv = privileges("metastore", ms.metastore_id)
for p in ["CREATE_SHARE", "CREATE_RECIPIENT"]:
    if not ms_admin and p not in ms_priv:
        missing.append(f"{p} on the metastore (GRANT {p} ON METASTORE TO `{ME}`)")

home = get_or_none(f"/api/2.1/unity-catalog/catalogs/{HOME}")
if home is None:
    missing.append(f"catalog {HOME} does not exist: create it, or set home_catalog in databricks.yml to a catalog you own")
elif home.get("owner") not in MINE and not ms_admin:
    hp = privileges("catalog", HOME)
    if not ({"ALL_PRIVILEGES", "MANAGE"} & hp or {"USE_CATALOG", "CREATE_SCHEMA"} <= hp):
        missing.append(f"USE CATALOG and CREATE SCHEMA on {HOME} (or ownership of it)")

if get_or_none(f"/api/2.1/unity-catalog/catalogs/{ANALYTICS}") is None and not ms_admin and "CREATE_CATALOG" not in ms_priv:
    missing.append(f"CREATE_CATALOG on the metastore, to create {ANALYTICS} (or create it yourself first)")

for name in SHARE_NAMES:
    sh = get_or_none(f"/api/2.1/unity-catalog/shares/{name}")
    if sh and sh.get("owner") not in MINE and not ms_admin:
        missing.append(f"share {name} already exists and is owned by {sh.get('owner')}: ask them to run setup, or transfer it to you")

# Account groups are optional: without rights to create them the demo still works, minus the groups overlay.
try:
    w.api_client.do("GET", "/api/2.0/account/scim/v2/Groups", query={"filter": 'displayName sw "pspd_demo_"'})
    CAN_GROUPS = True
except Exception as e:  # noqa: BLE001
    CAN_GROUPS = False
    print(f"WARNING: cannot manage account groups ({str(e)[:120]}). Skipping groups and their grants.")

if missing:
    raise Exception("Setup needs these permissions for " + ME + ":\n  - " + "\n  - ".join(missing))
print(f"Preflight OK for {ME} (metastore admin: {ms_admin})")

# COMMAND ----------

# MAGIC %md ## 1. Catalogs and schemas

# COMMAND ----------

loc = f" MANAGED LOCATION '{STORAGE}'" if STORAGE else ""
q(f"CREATE CATALOG IF NOT EXISTS {ANALYTICS}{loc} COMMENT 'Risk analytics'")
q(f"CREATE SCHEMA IF NOT EXISTS {S} COMMENT 'Entry/exit events and the aggregates shared from them'")
q(f"CREATE SCHEMA IF NOT EXISTS {HOME}.pspd_demo_cargo COMMENT 'Cargo manifests and exams'")
q(f"CREATE SCHEMA IF NOT EXISTS {HOME}.pspd_demo_reference COMMENT 'Reference data'")
q(f"CREATE SCHEMA IF NOT EXISTS {ANALYTICS}.risk_models COMMENT 'Risk model outputs'")
for target, text in [(f"CATALOG {ANALYTICS}", "Risk analytics"),
                     (f"SCHEMA {S}", "Entry/exit events and the aggregates shared from them"),
                     (f"SCHEMA {HOME}.pspd_demo_cargo", "Cargo manifests and exams"),
                     (f"SCHEMA {HOME}.pspd_demo_reference", "Reference data"),
                     (f"SCHEMA {ANALYTICS}.risk_models", "Risk model outputs")]:
    q(f"COMMENT ON {target} IS '{text}'")

# COMMAND ----------

# MAGIC %md ## 2. Empty the demo shares (so tables can be replaced, then re-added as the baseline)

# COMMAND ----------

SHARES = {  # name -> comment; same names as SHARE_NAMES
    "pspd_demo_interagency_reporting": "Aggregate reporting for an interagency partner.",
    "pspd_demo_field_office_ny": "Event-level data scoped to the New York field office only (partition filter).",
    "pspd_demo_research_partner": "Aggregates only, for an external research partner without Databricks (open sharing).",
    "pspd_demo_cargo_reporting": "Cargo exam reporting to interagency partner",
    "pspd_demo_risk_research": "Aggregate risk scores for research partner",
}
for name, comment in SHARES.items():
    q(f"CREATE SHARE IF NOT EXISTS {name} COMMENT '{comment}'")
    q(f"COMMENT ON SHARE {name} IS '{comment}'")
    share = w.api_client.do("GET", f"/api/2.1/unity-catalog/shares/{name}", query={"include_shared_data": "true"})
    # Remove by the alias recipients see (shared_as); removing by source name is refused.
    for o in share.get("objects", []):
        kind = "TABLE" if o.get("data_object_type") == "TABLE" else o.get("data_object_type", "TABLE")
        q(f"ALTER SHARE {name} REMOVE {kind} {o.get('shared_as') or o['name']}")

# COMMAND ----------

# MAGIC %md ## 3. Tables

# COMMAND ----------

q(f"""CREATE OR REPLACE TABLE {S}.entry_exit_events (
  event_id STRING, traveler_key STRING COMMENT 'Hashed traveler key', field_office STRING,
  port_code STRING, event_type STRING, event_date DATE, travel_mode STRING)
PARTITIONED BY (field_office)
TBLPROPERTIES (delta.enableChangeDataFeed = true)
COMMENT 'ADIS-ER-style entry/exit events, partitioned by field office'""")
q(f"""INSERT OVERWRITE {S}.entry_exit_events
SELECT concat('EV-', lpad(cast(id AS STRING), 7, '0')),
       substr(sha2(cast(id % 40000 AS STRING), 256), 1, 16),
       element_at(array('NEW YORK','LOS ANGELES','MIAMI','HOUSTON','SAN DIEGO','SEATTLE'), cast(id % 6 AS INT) + 1),
       element_at(array('JFK','LAX','MIA','IAH','SYS','SEA'), cast(id % 6 AS INT) + 1),
       IF(id % 2 = 0, 'ENTRY', 'EXIT'),
       date_add(DATE'2026-09-01', cast(id % 105 AS INT)),
       element_at(array('AIR','LAND','SEA'), cast(pmod(hash(id), 10) AS INT) % 3 + 1)
FROM range(250000)""")
q(f"""CREATE OR REPLACE TABLE {S}.port_daily_counts
COMMENT 'Aggregate: daily entry/exit counts by port, no traveler-level data' AS
SELECT field_office, port_code, event_date, event_type, travel_mode, count(*) AS events
FROM {S}.entry_exit_events GROUP BY ALL""")
q(f"""CREATE OR REPLACE TABLE {S}.overstay_indicators_monthly
COMMENT 'Aggregate: monthly overstay indicator rates by field office, small cells suppressed' AS
SELECT field_office, date_trunc('MONTH', event_date) AS month, count(DISTINCT traveler_key) AS travelers,
       round(avg(IF(pmod(hash(traveler_key), 100) < 3, 1.0, 0.0)), 4) AS overstay_rate
FROM {S}.entry_exit_events GROUP BY ALL HAVING count(DISTINCT traveler_key) >= 10""")
q(f"""CREATE OR REPLACE TABLE {S}.port_daily_counts_public TBLPROPERTIES (delta.enableDeletionVectors = false)
COMMENT 'Public extract: daily counts by port, cells under 10 suppressed, no history shared' AS
SELECT field_office, port_code, event_date, event_type, travel_mode, events FROM {S}.port_daily_counts WHERE events >= 10""")

# Cargo, reference and analytics tables (deletion vectors off so they can be shared without history).
NODV = "TBLPROPERTIES (delta.enableDeletionVectors = false)"
q(f"""CREATE OR REPLACE TABLE {HOME}.pspd_demo_reference.ports_of_entry {NODV} COMMENT 'Ports of entry and their field office' AS
SELECT * FROM VALUES ('1001','JFK Airport','NEW YORK'),('1002','Newark','NEW YORK'),('5201','Miami Seaport','MIAMI'),
  ('5206','Miami Airport','MIAMI'),('2704','Los Angeles','LOS ANGELES'),('3901','Chicago','CHICAGO')
  AS t(port_code, port_name, field_office)""")
q(f"""CREATE OR REPLACE TABLE {HOME}.pspd_demo_cargo.manifest_lines {NODV} COMMENT 'Event-level manifests' AS
SELECT concat('M', lpad(cast(id AS STRING), 7, '0')) AS manifest_id,
       element_at(array('1001','1002','5201','5206','2704','3901'), cast(id % 6 + 1 AS INT)) AS port_code,
       cast(id % 97 + 1 AS INT) AS hs_chapter, round(rand(7) * 250000, 2) AS declared_value,
       sha2(concat('importer', cast(id % 1800 AS STRING)), 256) AS importer_key,
       date_add('2026-09-01', cast(id % 90 AS INT)) AS arrival_date
FROM range(5000)""")
q(f"""CREATE OR REPLACE TABLE {HOME}.pspd_demo_cargo.container_exams_daily {NODV} COMMENT 'Daily exam aggregates' AS
SELECT arrival_date AS exam_date, port_code, count(*) AS exams, sum(CASE WHEN hs_chapter % 11 = 0 THEN 1 ELSE 0 END) AS findings
FROM {HOME}.pspd_demo_cargo.manifest_lines GROUP BY ALL""")
q(f"""CREATE OR REPLACE TABLE {ANALYTICS}.risk_models.model_features {NODV} COMMENT 'Per-entity features' AS
SELECT importer_key, count(*) AS shipments, avg(declared_value) AS avg_value, max(arrival_date) AS last_seen
FROM {HOME}.pspd_demo_cargo.manifest_lines GROUP BY importer_key""")
q(f"""CREATE OR REPLACE TABLE {ANALYTICS}.risk_models.risk_scores_monthly {NODV} COMMENT 'Monthly aggregate scores' AS
SELECT date_trunc('MONTH', m.arrival_date) AS month, p.field_office, round(avg(m.declared_value) / 250000, 3) AS avg_score,
       sum(CASE WHEN m.hs_chapter % 13 = 0 THEN 1 ELSE 0 END) AS flagged
FROM {HOME}.pspd_demo_cargo.manifest_lines m JOIN {HOME}.pspd_demo_reference.ports_of_entry p USING (port_code) GROUP BY ALL""")

# COMMAND ----------

# MAGIC %md ## 4. Entitlements, row filter and column mask
# MAGIC The person running this job gets NEW YORK and MIAMI (reporting); the other rows are example principals.

# COMMAND ----------

q(f"""CREATE OR REPLACE TABLE {S}.access_policy (principal STRING, field_office STRING, purpose STRING, approved_by STRING, expires DATE)
COMMENT 'Entitlement table: which person may read which field office, and for what purpose. Drives the row filter and column mask on entry_exit_events_internal.'""")
q(f"""INSERT INTO {S}.access_policy VALUES
 (current_user(), 'NEW YORK', 'reporting', 'PSPD data steward', DATE'2027-03-31'),
 (current_user(), 'MIAMI', 'reporting', 'PSPD data steward', DATE'2027-03-31'),
 ('analyst.example@cbp.example', 'LOS ANGELES', 'casework', 'PSPD data steward', DATE'2027-06-30'),
 ('auditor.example@cbp.example', 'SEATTLE', 'reporting', 'PSPD data steward', DATE'2027-01-31')""")
q(f"""CREATE OR REPLACE TABLE {S}.entry_exit_events_internal
COMMENT 'Internal copy of entry_exit_events. Not shared. Governed by a row filter and a column mask keyed to the signed-in user.'
AS SELECT * FROM {S}.entry_exit_events""")
q(f"""CREATE OR REPLACE FUNCTION {S}.rf_field_office(fo STRING) RETURNS BOOLEAN
COMMENT 'Row filter: a user sees only field offices granted to them in access_policy, until the grant expires.'
RETURN EXISTS (SELECT 1 FROM {S}.access_policy p WHERE p.principal = current_user() AND p.field_office = fo AND p.expires >= current_date())""")
q(f"""CREATE OR REPLACE FUNCTION {S}.mask_traveler_key(k STRING) RETURNS STRING
COMMENT 'Column mask: traveler_key is visible only to users whose access_policy purpose is casework.'
RETURN CASE WHEN EXISTS (SELECT 1 FROM {S}.access_policy p WHERE p.principal = current_user() AND p.purpose = 'casework'
  AND p.expires >= current_date()) THEN k ELSE concat('REDACTED-', right(k, 2)) END""")
q(f"ALTER TABLE {S}.entry_exit_events_internal SET ROW FILTER {S}.rf_field_office ON (field_office)")
q(f"ALTER TABLE {S}.entry_exit_events_internal ALTER COLUMN traveler_key SET MASK {S}.mask_traveler_key")

# COMMAND ----------

# MAGIC %md ## 5. Account groups and their grants
# MAGIC Groups are created at the account level through the workspace's SCIM proxy, so Unity Catalog can grant to them.

# COMMAND ----------

GROUPS = ["pspd_demo_analysts", "pspd_demo_data_stewards", "pspd_demo_ny_field_office"]
for g in GROUPS if CAN_GROUPS else []:
    found = w.api_client.do(
        "GET", "/api/2.0/account/scim/v2/Groups", query={"filter": f'displayName eq "{g}"'}
    ).get("Resources", [])
    if found:
        print(f"   group {g} exists")
        continue
    w.api_client.do(
        "POST",
        "/api/2.0/account/scim/v2/Groups",
        body={"schemas": ["urn:ietf:params:scim:schemas:core:2.0:Group"], "displayName": g},
    )
    print(f"   created account group {g}")

GRANTS = [
    *[f"GRANT USE CATALOG ON CATALOG {HOME} TO `{g}`" for g in GROUPS],
    *[f"GRANT USE SCHEMA ON SCHEMA {S} TO `{g}`" for g in GROUPS],
    f"GRANT SELECT ON TABLE {S}.port_daily_counts TO `pspd_demo_analysts`",
    f"GRANT SELECT ON TABLE {S}.overstay_indicators_monthly TO `pspd_demo_analysts`",
    f"GRANT SELECT, MODIFY ON TABLE {S}.access_policy TO `pspd_demo_data_stewards`",
    f"GRANT SELECT ON TABLE {S}.entry_exit_events TO `pspd_demo_data_stewards`",
    f"GRANT SELECT ON TABLE {S}.entry_exit_events_internal TO `pspd_demo_ny_field_office`",
    f"GRANT USE SCHEMA ON SCHEMA {HOME}.pspd_demo_cargo TO `pspd_demo_data_stewards`",
    f"GRANT USE SCHEMA ON SCHEMA {HOME}.pspd_demo_reference TO `pspd_demo_analysts`",
    f"GRANT SELECT ON TABLE {HOME}.pspd_demo_cargo.manifest_lines TO `pspd_demo_data_stewards`",
    f"GRANT SELECT ON TABLE {HOME}.pspd_demo_reference.ports_of_entry TO `pspd_demo_analysts`",
    f"GRANT USE CATALOG ON CATALOG {ANALYTICS} TO `pspd_demo_data_stewards`",
    f"GRANT USE SCHEMA ON SCHEMA {ANALYTICS}.risk_models TO `pspd_demo_data_stewards`",
    f"GRANT SELECT ON TABLE {ANALYTICS}.risk_models.model_features TO `pspd_demo_data_stewards`",
]
for g in GRANTS if CAN_GROUPS else []:
    q(g)

# COMMAND ----------

# MAGIC %md ## 6. Recipients
# MAGIC Tokens and activation links are never printed.

# COMMAND ----------

RECIPIENTS = {
    "pspd_demo_interagency_partner": ("OIDC_FEDERATION", "Interagency partner, OIDC federation (no long-lived token)."),
    "pspd_demo_ny_field_office": ("TOKEN", "Field office analytics team, open sharing token."),
    "pspd_demo_research_partner": ("TOKEN", "External research partner without Databricks."),
}
existing = {
    r["name"] for r in w.api_client.do("GET", "/api/2.1/unity-catalog/recipients").get("recipients", [])
}
for name, (auth, comment) in RECIPIENTS.items():
    if name in existing:
        q(f"COMMENT ON RECIPIENT {name} IS '{comment}'")
        continue
    try:
        w.api_client.do(
            "POST", "/api/2.1/unity-catalog/recipients", body={"name": name, "authentication_type": auth, "comment": comment}
        )
        print(f"   created recipient {name} ({auth})")
    except Exception as e:  # noqa: BLE001
        if auth != "OIDC_FEDERATION":
            raise
        # OIDC federation is not enabled on every metastore; a token recipient keeps the demo working.
        print(f"   OIDC federation unavailable ({e}); creating {name} as a TOKEN recipient instead")
        w.api_client.do(
            "POST", "/api/2.1/unity-catalog/recipients", body={"name": name, "authentication_type": "TOKEN", "comment": comment}
        )

# COMMAND ----------

# MAGIC %md ## 7. Share contents (the baseline) and recipient grants
# MAGIC PARTITION comes before AS. Tables with deletion vectors can only be shared WITH HISTORY.

# COMMAND ----------

ADDS = [
    ("pspd_demo_interagency_reporting", f"{S}.port_daily_counts", "", "reporting.port_daily_counts", "WITH HISTORY"),
    ("pspd_demo_interagency_reporting", f"{S}.overstay_indicators_monthly", "", "reporting.overstay_indicators_monthly", "WITH HISTORY"),
    ("pspd_demo_field_office_ny", f"{S}.entry_exit_events", "PARTITION (field_office = 'NEW YORK')", "field_office.entry_exit_events", "WITH HISTORY"),
    ("pspd_demo_research_partner", f"{S}.port_daily_counts_public", "", "public.port_daily_counts", "WITHOUT HISTORY"),
    ("pspd_demo_cargo_reporting", f"{HOME}.pspd_demo_cargo.container_exams_daily", "", "cargo.container_exams_daily", "WITH HISTORY"),
    ("pspd_demo_cargo_reporting", f"{HOME}.pspd_demo_reference.ports_of_entry", "", "reference.ports_of_entry", "WITHOUT HISTORY"),
    ("pspd_demo_risk_research", f"{ANALYTICS}.risk_models.risk_scores_monthly", "", "risk.risk_scores_monthly", "WITHOUT HISTORY"),
]
for share, table, partition, alias, history in ADDS:
    q(f"ALTER SHARE {share} ADD TABLE {table} {partition} AS {alias} {history}")

SHARE_GRANTS = [
    ("pspd_demo_interagency_reporting", "pspd_demo_interagency_partner"),
    ("pspd_demo_field_office_ny", "pspd_demo_ny_field_office"),
    ("pspd_demo_research_partner", "pspd_demo_research_partner"),
    ("pspd_demo_cargo_reporting", "pspd_demo_interagency_partner"),
    ("pspd_demo_risk_research", "pspd_demo_research_partner"),
]
for share, recipient in SHARE_GRANTS:
    q(f"GRANT SELECT ON SHARE {share} TO RECIPIENT {recipient}")

# COMMAND ----------

summary = q(f"""SELECT share_name, concat_ws('.', catalog_name, schema_name, table_name) AS source, concat_ws('.', shared_as_schema, shared_as_table) AS alias
FROM system.information_schema.table_share_usage WHERE share_name LIKE 'pspd\\\\_demo\\\\_%' ORDER BY 1, 2""").collect()
for r in summary:
    print(f"{r.share_name:36} {r.alias:42} <- {r.source}")
assert len(summary) == len(ADDS), f"expected {len(ADDS)} shared tables, found {len(summary)}"
print("Customs demo is in place.")
