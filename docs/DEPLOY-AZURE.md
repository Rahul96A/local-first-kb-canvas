# Deploying to Azure (demo hosting, under 10 USD/month)

This guide puts the app on a public HTTPS URL that clients can open with an access code. Everything
runs in one Azure resource group and is created by one script.

## What gets created

| Resource | Purpose | Approximate cost |
| --- | --- | --- |
| Azure Container Registry, **Basic** | Stores the app's Docker image | about 5 USD/month (billed daily) |
| Azure Container Apps, **Consumption** | Runs one container (sync server + web app), HTTPS and WebSockets included | about 0 USD when it scales to zero; about 2–4 USD/month if kept warm all month |
| Azure Storage account, **Standard LRS** | Continuous backup of the SQLite database (Litestream) | a few cents |
| Container Apps environment | Hosts the app. **No** Log Analytics workspace, so log ingestion costs nothing. | 0 USD |

Container Apps includes a monthly free grant (180,000 vCPU-seconds, 360,000 GiB-seconds and
2 million requests per subscription). A demo that scales to zero normally stays inside it.
Prices change, so check the [Azure pricing calculator](https://azure.microsoft.com/pricing/calculator/)
for your region. The script can also create a **budget alert** that e-mails you at 80% of the monthly
amount and when the forecast passes 100%.

### How it fits together

```
Browser ──HTTPS/WSS──▶ Container Apps ingress ──▶ container (Node: web app + /api + /sync)
                                                     │  SQLite at /data/sync.db
                                                     └─ Litestream ──▶ Blob Storage (replica)
```

- The container has no persistent disk. On start it **restores** the latest database replica from
  Blob Storage. While running, Litestream copies each committed write to Blob Storage within about a second.
- Each browser also keeps a full copy in IndexedDB and re-sends anything the server is missing
  when it reconnects. A cold start or restart therefore never loses edits that a client has.
- `maxReplicas` is 1 because live rooms are held in one process's memory.

## Prerequisites

- An Azure subscription, with the Azure CLI signed in (`az login`)
- **Either** Docker Desktop running (recommended), **or** pass `-UseAcrBuild` to build in Azure
  (ACR Tasks is not available on some free-trial subscriptions)
- Windows PowerShell 5.1+ or PowerShell 7

## Deploy

From the repository root:

```powershell
./deploy/azure/deploy.ps1 -Location centralindia -BudgetEmail you@example.com
```

Pick the region closest to your clients, for example `centralindia`, `westeurope` or `eastus`. The first run takes
5–10 minutes. It prints:

```
Deployment complete.
  URL:          https://kb-canvas.<random>.<region>.azurecontainerapps.io
  Editor code:  abcd-efgh-jkmn
  Viewer code:  pqrs-tuvw-xyz2
```

The secrets live in `deploy/azure/.deploy.env`, which is git-ignored: the token-signing secret, the
editor code and the viewer code. **Keep that file private.** Re-running the script reuses it, so the
codes and existing sign-ins stay valid.

### Parameters

| Parameter | Default | Meaning |
| --- | --- | --- |
| `-ResourceGroup` | `kb-canvas-demo` | Resource group to create or reuse |
| `-Location` | `eastus` | Azure region |
| `-AppName` | `kb-canvas` | Container app name (part of the URL) |
| `-MinReplicas` | `0` | `0` scales to zero (cheapest). `1` stays warm. |
| `-BudgetEmail` | none | Creates a monthly cost budget with e-mail alerts |
| `-BudgetAmount` | `10` | Budget in your billing currency |
| `-UseAcrBuild` | off | Build the image in Azure instead of local Docker |

## Running a client demo

1. **About 5 minutes before** the meeting, keep the app warm so nobody waits for a cold start:

   ```powershell
   az containerapp update -n kb-canvas -g kb-canvas-demo --min-replicas 1
   ```

2. Send the client the URL and the **editor code**, or the **viewer code** for read-only access.
3. Show collaboration by opening the URL in two browsers, or in one browser with `?as=Second%20User`
   appended. Each identity signs in separately.
4. Show offline editing with the sync badge's **Simulate offline** toggle. Edit in both windows, then go back online.
5. Afterwards, let it scale to zero again:

   ```powershell
   az containerapp update -n kb-canvas -g kb-canvas-demo --min-replicas 0
   ```

## Updating, logs and removal

| Task | Command |
| --- | --- |
| Deploy a new version | `./deploy/azure/deploy.ps1` (same parameters as the first run) |
| Live logs | `az containerapp logs show -n kb-canvas -g kb-canvas-demo --follow` |
| Change an access code | Edit `deploy/azure/.deploy.env`, then re-run `deploy.ps1` |
| Sign everyone out | Change `SYNC_SECRET` in `.deploy.env`, then re-run `deploy.ps1` |
| Delete everything, including all workspace data | `./deploy/azure/destroy.ps1` |

A healthy start logs lines like these:

```
[entrypoint] restoring /data/sync.db from Azure Blob Storage (if a replica exists)
[entrypoint] starting the sync server with continuous replication
[server] auth: access code + viewer code · serving client from /app/dist
```

## Security notes

- Access codes are shared secrets: anyone who has the editor code can edit. For named users,
  replace `/api/session` with your identity provider (see [Using your own login](#using-your-own-login)).
- Sign-in is rate limited to 10 failed attempts per 10 minutes per client address.
- Session tokens last 7 days (`sessionTtlHours` in `main.bicep`). Room tokens last 1 hour and are refreshed automatically.
- Responses carry a strict Content-Security-Policy, `X-Frame-Options: DENY` and `nosniff`.
- The registry uses admin credentials, stored as a Container Apps secret, so that no role assignments
  (Owner rights) are needed. For production, switch to a managed identity with `AcrPull`.

## Using your own login

The sync server only needs a session token signed with `SYNC_SECRET` (claims `sub`, `name`,
`room: "*"`, `role`, `exp`). To use Microsoft Entra ID, Auth0 or another provider:

1. Authenticate the user in your backend.
2. Call `issueSessionToken(secret, { userId, name, role }, ttlMs)` from `server/access.ts`, or sign the same claims with `server/auth.ts#signToken`.
3. Store the result where the client reads it (`src/sync/auth.ts`). The rest of the flow, room
   tokens over `/api/token` and WebSocket auth, stays the same.

## Other hosts

The image is a standard Linux container that listens on port 8080. Any host that supports
WebSockets can run it. Configure it with the environment variables listed in the README. Without
`AZURE_STORAGE_*` variables it runs without backup, so mount a persistent volume at `/data` instead.
