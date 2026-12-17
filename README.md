# Customs

What crosses the Delta Sharing boundary, and who let it. One graph of catalogs, tables, policies, groups,
shares and recipients, with posture rules and one-click fixes you can undo. It reads live Unity Catalog
metadata as the signed-in viewer; it brings no data of its own.

## Deploy it

You need the [Databricks CLI](https://docs.databricks.com/dev-tools/cli/install.html) (tested with v1.31), logged in
to the workspace:

```bash
databricks auth login --host https://<your-workspace>.cloud.databricks.com --profile <profile>
```

Then add a **target** to `databricks.yml` for your workspace. Leave the existing `default` and `e2` targets
alone; they are the live deployments.

### A. Fixes on (a workspace you own the shares in)

1. Copy the `default:` target, rename it, and set:

   ```yaml
   targets:
     mine:                                            # your name for it
       workspace:
         host: https://<your-workspace>.cloud.databricks.com
       variables:
         sql_warehouse_id:
           lookup:
             warehouse: "<an existing warehouse name>"  # see "Picking the warehouse"
         catalogs: <catalog>,<catalog>                 # what the app reads ("*" = every catalog)
         share_prefix: <prefix>                        # which shares ("*" = all)
   ```

2. Deploy and start:

   ```bash
   databricks bundle deploy  -t mine -p <profile>
   databricks bundle run app -t mine -p <profile>   # prints the app URL
   ```

### B. Read-only over real data (fixes off)

1. Copy the `e2:` target, rename it, and set your host. It creates its own small warehouse (2X-Small, stops
   after 10 idle minutes) and sees every catalog and share the viewer can see.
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
| `catalogs` | `test_frm_catalog,pspd_demo_analytics` | Catalogs the app may read. `"*"` = every catalog the viewer can see. Set this for your workspace. |
| `share_prefix` | `pspd_demo_` | Only shares (and principals) whose names start with this. `"*"` = all. Set this for your workspace. |
| `read_only` | `"false"` | `"true"` turns off every fix. Use it on workspaces with real data. |
| `app_name` | `customs` | App name, which is also the URL prefix. Change it if the workspace already has a `customs` app. |

### Let people in

Only you can open the app at first. In the workspace go to **Compute > Apps > customs** (or your `app_name`) **> Permissions** and
give viewers **CAN USE**. What they then see depends on their own Unity Catalog grants (see below).

### Using it

The app starts empty: pick shares and catalogs, and only those load. Above 300 tables it asks before
loading. Results are cached per viewer for 15 minutes; **Refresh** reloads straight away.

## Permissions

**To see the graph:** the app runs as whoever is viewing it, so each person only sees what Unity Catalog lets
them see. To see a share's full picture, a viewer must own it or be a metastore admin. To run
fixes, they also need the rights the fix uses (for example, ownership of the share). A viewer without
enough rights gets a message saying what is missing, not an error.

## What's in the bundle

| Piece | File |
|---|---|
| The app (React + Node, Databricks AppKit) | `client/`, `server/server.ts`, `config/queries/*.obo.sql` |
| Bundle config: app and targets | `databricks.yml` |

## Changing the app

```bash
npm install          # once
npm run dev          # local dev server, uses .env (copy .env.example)
npm run typegen      # after editing any SQL in config/queries; commit the generated types
npm run typecheck && npm run lint && npm test
```
