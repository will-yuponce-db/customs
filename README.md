# Customs

What crosses the Delta Sharing boundary, and who let it. One graph of catalogs, tables, policies, groups,
shares and recipients, with posture rules and one-click fixes you can undo. All demo data is generated (no real data) and
every object is named `pspd_demo_*`.

## Deploy it

You need the [Databricks CLI](https://docs.databricks.com/dev-tools/cli/install.html) (tested with v1.31), logged in
to the workspace:

```bash
databricks auth login --host https://<your-workspace>.cloud.databricks.com --profile <profile>
```

Then pick one of the two recipes. Each adds a **target** to `databricks.yml`; leave the existing `default`
and `e2` targets alone, they are the live deployments.

### A. Demo workspace (generated data, fixes on)

1. In `databricks.yml`, copy the whole `default:` target, **including its `resources:` block** (that is
   where the `setup_demo` and `teardown_demo` jobs live), rename it, and change the top part:

   ```yaml
   targets:
     mydemo:                                          # your name for it
       workspace:
         host: https://<your-workspace>.cloud.databricks.com
       variables:
         sql_warehouse_id:
           lookup:
             warehouse: "<an existing warehouse name>"  # see "Picking the warehouse"
         home_catalog: <a catalog you own>             # demo schemas are created here
         analytics_catalog: pspd_demo_analytics        # second demo catalog, created if missing
         catalogs: <home_catalog>,pspd_demo_analytics  # what the app reads: both catalogs above
         analytics_storage: ""                         # only needed if the metastore has no default storage
       resources:
         jobs: ...                                     # copied unchanged from the default target
   ```

2. Deploy, build the demo data, start the app:

   ```bash
   databricks bundle deploy          -t mydemo -p <profile>
   databricks bundle run setup_demo  -t mydemo -p <profile>   # about 90 s; checks your permissions first
   databricks bundle run app         -t mydemo -p <profile>   # prints the app URL
   ```

Rerun `setup_demo` any time to reset the demo, which undoes any fixes tried in the app. To remove all of it:
`databricks bundle run teardown_demo -t mydemo -p <profile> --params confirm=DELETE`.

### B. Read-only over real data (no demo data, fixes off)

1. Copy the `e2:` target, rename it, and set your host. It creates its own small warehouse (2X-Small, stops
   after 10 idle minutes), sees every catalog and share the viewer can see, and has no demo jobs.
2. Deploy and start:

   ```bash
   databricks bundle deploy  -t myreal -p <profile>
   databricks bundle run app -t myreal -p <profile>
   ```

### Picking the warehouse

| Option | In the target's `variables:` |
|---|---|
| An existing warehouse, by name | `sql_warehouse_id: {lookup: {warehouse: "<name>"}}` |
| An existing warehouse, by ID | `sql_warehouse_id: <id>` |
| A new one, just for the app | a `sql_warehouses` resource, with `sql_warehouse_id: ${resources.sql_warehouses.customs.id}` (as in `e2`) |

Attaching an existing warehouse needs CAN MANAGE on it. If you don't have that anywhere, use a new one.

### Scope settings (optional)

| Variable | Default | Meaning |
|---|---|---|
| `catalogs` | `test_frm_catalog,pspd_demo_analytics` | Catalogs the app may read. `"*"` = every catalog the viewer can see. |
| `share_prefix` | `pspd_demo_` | Only shares (and principals) whose names start with this. `"*"` = all. |
| `read_only` | `"false"` | `"true"` turns off every fix. Use it on workspaces with real data. |
| `app_name` | `customs` | App name, which is also the URL prefix. Change it if the workspace already has a `customs` app. |

### Let people in

Only you can open the app at first. In the workspace go to **Compute > Apps > customs** (or your `app_name`) **> Permissions** and
give viewers **CAN USE**. What they then see depends on their own Unity Catalog grants (see below).

### Using it

The app starts empty: pick shares and catalogs, and only those load. Above 300 tables it asks before
loading. Results are cached per viewer for 15 minutes; **Refresh** reloads straight away.

## Permissions

**To run `setup_demo`** (it checks these first and lists anything missing before it changes anything):

| Needed | Why |
|---|---|
| `CREATE SHARE` and `CREATE RECIPIENT` on the metastore | creates the 5 shares and 3 recipients |
| Own `home_catalog`, or `USE CATALOG` + `CREATE SCHEMA` on it | creates the demo schemas and tables |
| `CREATE CATALOG` on the metastore | creates the analytics catalog, if it doesn't exist yet |
| Workspace admin *(optional)* | creates the 3 demo groups; without it, the setup skips groups and the rest still works |

Shares and recipients are named per metastore, so set up the demo once per metastore.

**To see the graph:** the app runs as whoever is viewing it, so each person only sees what Unity Catalog lets
them see. To see the whole graph, a viewer must own the `pspd_demo_` shares or be a metastore admin. To run
fixes, they also need the rights the fix uses (for example, ownership of the share). A viewer without
enough rights gets a message saying what is missing, not an error.

## What's in the bundle

| Piece | File |
|---|---|
| The app (React + Node, Databricks AppKit) | `client/`, `server/server.ts`, `config/queries/*.obo.sql` |
| `setup_demo` job | `seed/setup_demo.py` |
| `teardown_demo` job | `seed/teardown_demo.py` |
| Bundle config: app, jobs, targets | `databricks.yml` |

## Changing the app

```bash
npm install          # once
npm run dev          # local dev server, uses .env (copy .env.example)
npm run typegen      # after editing any SQL in config/queries; commit the generated types
npm run typecheck && npm run lint && npm test
```
