# Local-First Knowledge Canvas

A local-first, real-time collaborative workspace that combines a block-based rich-text document
with an infinite 2D whiteboard, both backed by one Yjs document.

- **Document mode**: TipTap editor bound to a `Y.XmlFragment`, with collaborative carets and canvas embeds.
- **Canvas mode**: SVG infinite canvas (pan, zoom, sticky notes, shapes, text, connectors,
  marquee multi-select, bounding-box resize, z-ordering, remote pointers and selections).
- **Split mode**: both views side by side. Headings can be sent to the canvas as linked stickies,
  and canvas regions can be embedded live in the document.
- **Offline first**: every change lands in IndexedDB first. The app works without the server and
  reconciles when it reconnects.
- **Hostable demo**: one Docker image (web app and sync server) with access-code sign-in, and a
  one-command Azure deployment that targets under 10 USD/month. See [docs/DEPLOY-AZURE.md](docs/DEPLOY-AZURE.md).

## Requirements

- Node.js **22.12+** (the server uses `better-sqlite3`, which ships prebuilt binaries for current Node versions)
- A current Chromium, Firefox or Safari

## Setup

```powershell
npm install
```

```powershell
npm run dev
```

`npm run dev` starts two processes:

| Process | URL | Notes |
| --- | --- | --- |
| Vite client | http://localhost:5173 | proxies `/api` and `/sync` to the sync server |
| Sync server | ws://localhost:1234/sync/:room | SQLite database at `data/sync.db` |

Open http://localhost:5173. To see multiplayer, open a second window as another user:

- `http://localhost:5173/?as=Bob`: a different identity (name and colour are stored per alias)
- `http://localhost:5173/?as=Guest&role=viewer`: read-only. The server rejects writes from viewers.
- `http://localhost:5173/#/w/<workspace-id>`: a specific workspace. The **New** button creates one.

Use the sync badge in the header to **simulate going offline**. Edit in both windows, then go back online and watch the edits reconcile.

### Other scripts

| Command | What it does |
| --- | --- |
| `npm run typecheck` | `tsc` over the client (`tsconfig.json`) and server/tests/scripts (`tsconfig.node.json`) |
| `npm test` | Node test runner: offline conflict merge, rollback, IndexedDB persistence, snapshot store, server auth/permissions/SQLite |
| `npm run simulate` | Narrated two-client offline-conflict simulation (see below) |
| `npm run build` | typecheck, client bundle in `dist/`, server bundle in `dist-server/` |
| `npm start` | run the bundled server (serves `dist/` when `NODE_ENV=production`) |
| `npm run start:server` | run the sync server from source without file watching |

### Environment variables

Server (`server/index.ts`):

| Variable | Default | Meaning |
| --- | --- | --- |
| `SYNC_PORT` | `1234` | Port. Deliberately not `PORT`, which dev tooling often sets for the client. |
| `HOST` | `0.0.0.0` | Bind address |
| `DATABASE_PATH` | `data/sync.db` | SQLite file |
| `SYNC_SECRET` | dev-only value | HMAC secret for room tokens. **Required** when `NODE_ENV=production`. |
| `ALLOW_DEV_TOKENS` | `true` unless production | Enables `POST /api/token`, which issues tokens without real auth |
| `CORS_ORIGIN` | `*` | `Access-Control-Allow-Origin` for `/api` |
| `QUARANTINE_TIMEOUT_MS` | `8000` | Time a client has to revert a rejected update before the server compensates |
| `ACCESS_CODE` | none | Turns on access-code sign-in (editor role) and turns off dev tokens. At least 8 characters. |
| `VIEWER_ACCESS_CODE` | none | Optional second code that grants read-only access |
| `SESSION_TTL_HOURS` | `168` | How long a sign-in lasts |
| `STATIC_DIR` | `dist` in production | Serve the built client from this directory |
| `TRUST_PROXY` | `false` | Use `X-Forwarded-For` for the client address (sign-in rate limiting) behind a proxy |

Client (Vite): `VITE_SYNC_URL` (e.g. `wss://sync.example.com/sync`) and `VITE_HTTP_URL` (token
endpoint origin). Both default to the page origin and go through the dev proxy. `SYNC_SERVER_URL` changes the dev proxy's target.

### Authentication modes

| Mode | When | How it works |
| --- | --- | --- |
| Development | `npm run dev` with no `ACCESS_CODE` | `/api/token` signs any identity it is asked for. Never expose this publicly. |
| Access code | `ACCESS_CODE` set (the Azure deployment does this) | Visitors sign in with a code and get a 7-day session. `/api/token` requires that session and issues 1-hour room tokens. |
| Your identity provider | Replace `/api/session` | Sign the same session claims after your own login. See [docs/DEPLOY-AZURE.md](docs/DEPLOY-AZURE.md#using-your-own-login). |

To try access-code mode locally, run `npm run build`, then start the bundled server:

```powershell
$env:NODE_ENV='production'; $env:SYNC_SECRET='local-test-secret-change-me'; $env:ACCESS_CODE='demo-code-1234'; npm start
```

Then open http://localhost:1234.

## Docker and Azure

```powershell
docker build -t kb-canvas .
```

```powershell
docker run -p 8081:8080 -e SYNC_SECRET=change-me-to-a-long-secret -e ACCESS_CODE=demo-code-1234 kb-canvas
```

To deploy to Azure Container Apps, with SQLite backed up continuously to Blob Storage:

```powershell
./deploy/azure/deploy.ps1 -Location centralindia -BudgetEmail you@example.com
```

[docs/DEPLOY-AZURE.md](docs/DEPLOY-AZURE.md) covers the costs, running a client demo, logs, updates and teardown.

## Offline conflict simulation

```powershell
npm run simulate
```

`scripts/simulate-offline-conflict.ts` starts an in-process sync server (in-memory SQLite) and two
headless clients, Alice and Bob. They use the same CRDT, rollback and sync modules as the browser. The scenario:

1. Alice seeds a sticky note, two shapes R1/R2, a diamond N and a paragraph. Both clients sync.
2. Both go **offline**.
3. Alice moves the sticky, brings R1 to front, **deletes N**, and appends to the paragraph.
4. Bob rewrites and recolours the same sticky, brings R2 to front, **draws a connector to N**, and prepends to the paragraph.
5. Alice reconnects, then Bob does.

Expected (and checked) outcome:

- The sticky keeps Alice's position *and* Bob's text and colour (field-level merge on a nested `Y.Map`).
- R1/R2 end up in the same order on every replica. The concurrent identical fractional keys are tie-broken by id.
- The paragraph reads `Bob: Shared paragraph — appended by Alice` (character-level merge).
- The server **rejects** Bob's connector because it would dangle. Bob's client reverts **only that action**,
  everything else from his offline session is kept, and the server logs `RESOLVED … (client reverted)`.
- All replicas, including the server's, converge with zero schema violations.

The same scenario runs as an assertion-based test in `tests/offlineConflict.test.ts`.

## Architecture

```
src/
  types/crdt.ts              Typed CRDT schema: CanvasElement union, workspace meta, presence, violations
  crdt/
    TypedYDoc.ts             TypedYDoc<TSchema>: typed getMap/getArray/getXmlFragment/transact
    workspaceSchema.ts       The workspace schema (docBlocks, canvasNodes, workspaceMeta)
    useYjsSelector.ts        useSyncExternalStore + deep-frozen, structurally shared snapshots
    snapshotStore.ts         Framework-agnostic store behind the hook (restricted observeDeep invalidation)
    canvasModel.ts           Element CRUD on nested Y.Maps, fractional z-index, parsing/validation
    metaModel.ts             Workspace title/mode/embeds
    validation.ts            Schema invariants shared by client and server
    optimisticRollback.ts    Optimistic actions, bounded UndoManager, selective revert, reconciliation
    updateSummary.ts         Which Yjs items an update/transaction touched (for ACK/REJECT matching)
    migrations.ts            CRDT schema migrations
  storage/indexedDbPersistence.ts   Update log + checkpoints, versioned IndexedDB schema
  sync/SyncConnection.ts     y-websocket wrapper: auth, backoff, heartbeat, online/offline, status
  session/                   Workspace session wiring, identity, presence
  components/                Workspace shell, CanvasBoard, DocumentEditor, sync indicator, presence
server/
  index.ts                   Entry point (env config, graceful shutdown)
  server.ts                  HTTP (/api/health, /api/token) + WebSocket upgrade with token auth
  room.ts                    Per-room Y.Doc, validation, quarantine/compensation, awareness relay
  persistence.ts             SQLite: update log + compacted state BLOBs
  auth.ts                    HMAC room tokens
```

### Data model

- `canvasNodes: Y.Map<Y.Map>`: one **nested `Y.Map` per element**, so concurrent edits to different
  fields of the same element (position and colour, for example) both survive. Text content is a `Y.Text`.
- `zIndex` is a **fractional-indexing** key. Reordering rewrites one key instead of renumbering, and
  concurrent identical keys are ordered by element id, which is deterministic on every replica.
- `docBlocks: Y.XmlFragment` holds the TipTap document. Headings carry a stable `blockId` for canvas links.
- `workspaceMeta: Y.Map<unknown>` holds title, mode, schema version and `embed:<id>` link records.

### Local persistence

`WorkspaceIndexedDB` appends each Yjs update (batched every ~25 ms) to an `updates` store. Every N
updates it folds the log into a `checkpoints` record and keeps the last 3. If the newest checkpoint
is corrupt, hydration falls back to an older one. Hydration is one `mergeUpdates` + `applyUpdate`,
which takes well under 50 ms for typical boards. Database and record formats are versioned and migrated on open.

### Optimistic actions and rollback

Every user gesture (a whole drag, resize, text edit and so on) is **one action** with its own
`OptimisticOrigin`. A bounded `Y.UndoManager` records one stack item per action. An action can be
reverted **wherever it sits in the stack** by replaying just that stack item through a throwaway
UndoManager. That inverts only that action's own items, so later local actions and concurrent peer
edits are untouched.

Validation runs twice:

1. **Locally on commit.** An action that introduces a new invariant violation is reverted immediately.
2. **On the server.** Every incoming update is applied to a shadow copy of the room and validated.
   - If the update introduces violations, it is **quarantined** (Yjs needs contiguous clocks, so it can't just be dropped) and the author gets a `REJECT` naming the offending entities.
   - The client reverts the matching actions. The server re-validates the quarantine plus the revert and accepts them together (`RESOLVED client-reverted`).
   - If the client can't revert in time, for example because it reloaded and lost its action log, the server applies and immediately undoes the quarantined updates itself (`RESOLVED server-compensated`).
   - Writes from viewers are always compensated by the server.

### Sync status

| Badge | Meaning |
| --- | --- |
| `Synced` | Connected, server state received, no unacknowledged actions |
| `Offline - Saving Locally` | Browser offline, server unreachable or simulated offline. Edits go to IndexedDB. |
| `Reconciling...` | Connected and exchanging state, or actions waiting for ACK/REJECT |

Connection health combines `navigator.onLine` events with an application-level heartbeat
(ping/pong over the sync socket), which catches half-open connections. Reconnects use capped
exponential backoff, and the token is refreshed before it expires.

## Keyboard shortcuts

| Keys | Action |
| --- | --- |
| `Alt+1` / `Alt+2` / `Alt+3` | Document / Canvas / Split mode |
| `Ctrl+Z` / `Ctrl+Shift+Z` (or `Ctrl+Y`) | Undo / redo your own actions (canvas: action stack, document: the editor's collaborative undo) |
| `V H S R O D T C` | Canvas tools: select, pan, sticky, rectangle, ellipse, diamond, text, connector |
| `Space` + drag | Pan |
| `Ctrl` + wheel | Zoom at cursor |
| `Enter` / double-click | Edit the selected element's text |
| `[` `]` (with `Shift`: to back/front) | Reorder layers |
| `Delete` / `Backspace` | Delete selection (attached connectors and embeds are removed too) |

## License

Proprietary. All rights reserved; see [LICENSE](LICENSE). Third-party dependencies keep their own
licenses. All runtime dependencies are MIT, except `fractional-indexing`, which is CC0-1.0.
