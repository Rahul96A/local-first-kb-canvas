/**
 * Wraps `y-websocket`'s WebsocketProvider with:
 *  - token auth (refreshed before reconnects), exponential backoff (provider built-in, capped)
 *  - network detection: `navigator.onLine` events + an application-level heartbeat
 *  - the reconciliation channel (ACK / REJECT / RESOLVED) feeding the rollback manager
 *  - a derived, subscribable sync status for the UI
 */
import * as decoding from 'lib0/decoding'
import * as encoding from 'lib0/encoding'
import { WebsocketProvider } from 'y-websocket'
import type { Awareness } from 'y-protocols/awareness'
import type { OptimisticRollbackManager } from '../crdt/optimisticRollback'
import type { WorkspaceDoc } from '../crdt/workspaceSchema'
import {
  CLOSE_FORBIDDEN,
  CLOSE_UNAUTHORIZED,
  HEARTBEAT_PING,
  HEARTBEAT_PONG,
  MESSAGE_HEARTBEAT,
  MESSAGE_RECONCILE,
  encodeHeartbeat,
  readReconcile,
} from './protocol'
import { tokenExpiresAt } from './token'

export type SyncStatus = 'connecting' | 'synced' | 'reconciling' | 'offline' | 'unauthorized'

export interface SyncSnapshot {
  readonly status: SyncStatus
  readonly browserOnline: boolean
  readonly manualOffline: boolean
  readonly connected: boolean
  readonly serverSynced: boolean
  readonly pendingActions: number
  readonly openRejections: number
  readonly reconnectAttempts: number
  readonly lastError: string | null
}

type WebSocketCtor = NonNullable<ConstructorParameters<typeof WebsocketProvider>[3]>['WebSocketPolyfill']

export interface SyncConnectionOptions {
  /** e.g. `ws://localhost:5173/sync`; the room name is appended by y-websocket. */
  readonly serverUrl: string
  readonly room: string
  readonly doc: WorkspaceDoc
  readonly awareness: Awareness
  readonly rollback: OptimisticRollbackManager
  readonly getToken: () => Promise<string>
  readonly WebSocketPolyfill?: WebSocketCtor
  readonly heartbeatIntervalMs?: number
  readonly heartbeatTimeoutMs?: number
  readonly maxBackoffMs?: number
}

const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000

function browserReportsOnline(): boolean {
  return typeof navigator === 'undefined' || typeof navigator.onLine !== 'boolean' ? true : navigator.onLine
}

export class SyncConnection {
  readonly provider: WebsocketProvider
  private readonly options: SyncConnectionOptions
  private readonly listeners = new Set<() => void>()
  private snapshot: SyncSnapshot
  private browserOnline = browserReportsOnline()
  private manualOffline = false
  private unauthorized = false
  private authFailures = 0
  private lastError: string | null = null
  private lastPong = Date.now()
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private token: string | null = null
  private tokenFailures = 0
  private tokenRetryTimer: ReturnType<typeof setTimeout> | null = null
  private destroyed = false
  private readonly disposers: Array<() => void> = []

  constructor(options: SyncConnectionOptions) {
    this.options = options
    this.provider = new WebsocketProvider(options.serverUrl, options.room, options.doc.ydoc, {
      connect: false,
      awareness: options.awareness,
      maxBackoffTime: options.maxBackoffMs ?? 10_000,
      // Every update must pass the server's validation, so tabs do not shortcut through BroadcastChannel.
      disableBc: true,
      resyncInterval: 60_000,
      ...(options.WebSocketPolyfill !== undefined ? { WebSocketPolyfill: options.WebSocketPolyfill } : {}),
    })
    this.installMessageHandlers()
    this.snapshot = this.computeSnapshot()

    const onStatus = (event: { status: 'connected' | 'disconnected' | 'connecting' }): void => {
      if (event.status === 'connected') {
        this.lastPong = Date.now()
        this.lastError = null
      }
      this.refresh()
    }
    const onSync = (): void => {
      this.authFailures = 0
      this.refresh()
    }
    const onClose = (event: CloseEvent | null): void => {
      if (event !== null && event.code !== 1000 && event.code !== 1005) this.lastError = `Connection closed (${event.code}${event.reason ? `: ${event.reason}` : ''})`
      void this.refreshTokenIfNeeded()
      this.refresh()
    }
    const onClosed = (event: { code: number; reason: string }): void => {
      // Permanent close (44xx). An expired token is recoverable once; anything else is not.
      if ((event.code === CLOSE_UNAUTHORIZED || event.code === CLOSE_FORBIDDEN) && this.authFailures === 0) {
        this.authFailures++
        void this.refreshToken().then(() => this.connectIfAllowed())
      } else {
        this.unauthorized = true
        this.lastError = event.reason || 'Access denied'
      }
      this.refresh()
    }
    const onError = (): void => {
      this.lastError = 'Connection error'
      this.refresh()
    }
    this.provider.on('status', onStatus)
    this.provider.on('sync', onSync)
    this.provider.on('connection-close', onClose)
    this.provider.on('closed', onClosed)
    this.provider.on('connection-error', onError)
    this.disposers.push(() => {
      this.provider.off('status', onStatus)
      this.provider.off('sync', onSync)
      this.provider.off('connection-close', onClose)
      this.provider.off('closed', onClosed)
      this.provider.off('connection-error', onError)
    })
    this.disposers.push(options.rollback.subscribe(() => this.refresh()))

    if (typeof window !== 'undefined') {
      const goOnline = (): void => {
        this.browserOnline = true
        this.connectIfAllowed()
        this.refresh()
      }
      const goOffline = (): void => {
        this.browserOnline = false
        this.provider.disconnect()
        this.refresh()
      }
      window.addEventListener('online', goOnline)
      window.addEventListener('offline', goOffline)
      this.disposers.push(() => {
        window.removeEventListener('online', goOnline)
        window.removeEventListener('offline', goOffline)
      })
    }
  }

  /** Fetches a token and connects (unless offline). */
  async start(): Promise<void> {
    this.startHeartbeat()
    if (this.manualOffline || !this.browserOnline) return
    await this.refreshToken()
    this.connectIfAllowed()
  }

  /** Simulate going offline (keeps editing locally; changes queue in IndexedDB + the Y.Doc). */
  setManualOffline(offline: boolean): void {
    this.manualOffline = offline
    if (offline) this.provider.disconnect()
    else this.connectIfAllowed()
    this.refresh()
  }

  private connectIfAllowed(): void {
    if (this.destroyed || this.manualOffline || !this.browserOnline || this.unauthorized) return
    if (this.token === null) {
      void this.refreshToken().then(() => {
        if (this.token !== null) this.connectIfAllowed()
      })
      return
    }
    this.provider.connect()
  }

  private async refreshToken(): Promise<void> {
    try {
      this.token = await this.options.getToken()
      this.provider.params = { ...this.provider.params, token: this.token }
      this.tokenFailures = 0
    } catch (error) {
      this.lastError = error instanceof Error ? `Token request failed: ${error.message}` : 'Token request failed'
      this.tokenFailures++
      this.scheduleTokenRetry()
      this.refresh()
    }
  }

  /** The auth endpoint is down (server offline): retry with the same capped exponential backoff. */
  private scheduleTokenRetry(): void {
    if (this.tokenRetryTimer !== null || this.destroyed) return
    const delay = Math.min(2 ** this.tokenFailures * 250, this.options.maxBackoffMs ?? 10_000)
    this.tokenRetryTimer = setTimeout(() => {
      this.tokenRetryTimer = null
      this.connectIfAllowed()
    }, delay)
  }

  private async refreshTokenIfNeeded(): Promise<void> {
    const expiresAt = this.token === null ? 0 : tokenExpiresAt(this.token)
    if (expiresAt - Date.now() < TOKEN_REFRESH_MARGIN_MS) await this.refreshToken()
  }

  private installMessageHandlers(): void {
    this.provider.messageHandlers[MESSAGE_RECONCILE] = (_encoder, decoder) => {
      const message = readReconcile(decoder)
      if (message === null) {
        console.warn('[sync] ignored malformed reconcile message')
        return
      }
      this.options.rollback.handleReconcile(message)
      this.refresh()
    }
    this.provider.messageHandlers[MESSAGE_HEARTBEAT] = (encoder, decoder) => {
      const kind = decoding.readVarUint(decoder)
      if (kind === HEARTBEAT_PING) {
        encoding.writeVarUint(encoder, MESSAGE_HEARTBEAT)
        encoding.writeVarUint(encoder, HEARTBEAT_PONG)
      } else if (kind === HEARTBEAT_PONG) {
        this.lastPong = Date.now()
      }
    }
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer !== null) return
    const interval = this.options.heartbeatIntervalMs ?? 10_000
    const timeout = this.options.heartbeatTimeoutMs ?? 25_000
    this.heartbeatTimer = setInterval(() => {
      const ws = this.provider.ws
      if (ws === null || !this.provider.wsconnected) return
      if (Date.now() - this.lastPong > timeout) {
        // Half-open connection (e.g. laptop woke up, NAT dropped): force a reconnect.
        this.lastError = 'Heartbeat timed out'
        ws.close()
        this.refresh()
        return
      }
      try {
        ws.send(encodeHeartbeat(HEARTBEAT_PING))
      } catch {
        ws.close()
      }
    }, interval)
  }

  private computeSnapshot(): SyncSnapshot {
    const rollbackState = this.options.rollback.getState()
    const connected = this.provider.wsconnected
    let status: SyncStatus
    if (this.unauthorized) status = 'unauthorized'
    else if (this.manualOffline || !this.browserOnline) status = 'offline'
    else if (!connected) status = this.provider.wsUnsuccessfulReconnects === 0 && this.lastError === null ? 'connecting' : 'offline'
    else if (!this.provider.synced || rollbackState.pending > 0 || rollbackState.reconciling > 0) status = 'reconciling'
    else status = 'synced'
    return {
      status,
      browserOnline: this.browserOnline,
      manualOffline: this.manualOffline,
      connected,
      serverSynced: this.provider.synced,
      pendingActions: rollbackState.pending,
      openRejections: rollbackState.reconciling,
      reconnectAttempts: this.provider.wsUnsuccessfulReconnects,
      lastError: this.lastError,
    }
  }

  private refresh(): void {
    const next = this.computeSnapshot()
    const prev = this.snapshot
    const changed = (Object.keys(next) as Array<keyof SyncSnapshot>).some((key) => next[key] !== prev[key])
    if (!changed) return
    this.snapshot = next
    for (const listener of [...this.listeners]) listener()
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getSnapshot = (): SyncSnapshot => this.snapshot

  /** Resolves once the provider has completed a sync round with the server. */
  whenSynced(timeoutMs = 10_000): Promise<void> {
    if (this.provider.synced) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.provider.off('sync', onSync)
        reject(new Error('Timed out waiting for sync'))
      }, timeoutMs)
      const onSync = (synced: boolean): void => {
        if (!synced) return
        clearTimeout(timer)
        this.provider.off('sync', onSync)
        resolve()
      }
      this.provider.on('sync', onSync)
    })
  }

  destroy(): void {
    this.destroyed = true
    if (this.heartbeatTimer !== null) clearInterval(this.heartbeatTimer)
    if (this.tokenRetryTimer !== null) clearTimeout(this.tokenRetryTimer)
    for (const dispose of this.disposers.splice(0)) dispose()
    this.provider.destroy()
    this.listeners.clear()
  }
}
