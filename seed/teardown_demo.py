# Databricks notebook source
# MAGIC %md
# MAGIC # Customs demo teardown
# MAGIC Drops everything `setup_demo` created: the 5 `pspd_demo_` shares, the 3 recipients, the demo schemas
# MAGIC in the home catalog, the analytics catalog and the 3 account groups. Nothing else is touched.
# MAGIC This cannot be undone, so it only runs when `confirm` is set to `DELETE`:
# MAGIC `databricks bundle run teardown_demo --params confirm=DELETE`

# COMMAND ----------

dbutils.widgets.text("home_catalog", "test_frm_catalog")
dbutils.widgets.text("analytics_catalog", "pspd_demo_analytics")
dbutils.widgets.text("confirm", "")

import re

HOME = dbutils.widgets.get("home_catalog").strip()
ANALYTICS = dbutils.widgets.get("analytics_catalog").strip()
for c in (HOME, ANALYTICS):
    assert re.fullmatch(r"[a-z0-9_]+", c), f"invalid catalog name {c!r}"
if dbutils.widgets.get("confirm") != "DELETE":
    raise Exception("Refusing to tear down: rerun with confirm=DELETE.")

from databricks.sdk import WorkspaceClient

w = WorkspaceClient()


def q(stmt: str):
    print(">>", stmt)
    spark.sql(stmt)


for s in ["interagency_reporting", "field_office_ny", "research_partner", "cargo_reporting", "risk_research"]:
    q(f"DROP SHARE IF EXISTS pspd_demo_{s}")
for r in ["interagency_partner", "ny_field_office", "research_partner"]:
    q(f"DROP RECIPIENT IF EXISTS pspd_demo_{r}")
for sc in ["pspd_sharing_demo", "pspd_demo_cargo", "pspd_demo_reference"]:
    q(f"DROP SCHEMA IF EXISTS {HOME}.{sc} CASCADE")
q(f"DROP CATALOG IF EXISTS {ANALYTICS} CASCADE")

for g in ["pspd_demo_analysts", "pspd_demo_data_stewards", "pspd_demo_ny_field_office"]:
    for grp in w.api_client.do("GET", "/api/2.0/account/scim/v2/Groups", query={"filter": f'displayName eq "{g}"'}).get("Resources", []):
        w.api_client.do("DELETE", f"/api/2.0/account/scim/v2/Groups/{grp['id']}")
        print(f"   deleted account group {g}")
print("Teardown complete.")
