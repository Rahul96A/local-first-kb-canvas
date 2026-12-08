/**
 * Compile-time typed facade over a Y.Doc.
 *
 * A schema is a plain object of root-type descriptors (`yMap<V>()`, `yArray<V>()`, `yXmlFragment()`,
 * `yText()`). `TypedYDoc<TSchema>` then only allows `getMap` on keys declared as maps, `getArray` on
 * keys declared as arrays, etc., and hands `transact` callbacks a fully typed `root` object.
 */
import * as Y from 'yjs'

// ─── Root type descriptors ───────────────────────────────────────────────────

export interface YMapSpec<V> {
  readonly kind: 'map'
  /** Phantom field carrying the value type; never set at runtime. */
  readonly __value?: V
}
export interface YArraySpec<V> {
  readonly kind: 'array'
  readonly __value?: V
}
export interface YXmlFragmentSpec {
  readonly kind: 'xmlFragment'
}
export interface YTextSpec {
  readonly kind: 'text'
}

export type RootSpec = YMapSpec<unknown> | YArraySpec<unknown> | YXmlFragmentSpec | YTextSpec
export type RootKind = RootSpec['kind']
export type SchemaDefinition = Readonly<Record<string, RootSpec>>

export const yMap = <V>(): YMapSpec<V> => ({ kind: 'map' })
export const yArray = <V>(): YArraySpec<V> => ({ kind: 'array' })
export const yXmlFragment = (): YXmlFragmentSpec => ({ kind: 'xmlFragment' })
export const yText = (): YTextSpec => ({ kind: 'text' })

// ─── Type-level mapping ──────────────────────────────────────────────────────

export type RootTypeOf<S extends RootSpec> =
  S extends YMapSpec<infer V>
    ? Y.Map<V>
    : S extends YArraySpec<infer V>
      ? Y.Array<V>
      : S extends YXmlFragmentSpec
        ? Y.XmlFragment
        : S extends YTextSpec
          ? Y.Text
          : never

export type RootTypes<TSchema extends SchemaDefinition> = {
  readonly [K in keyof TSchema]: RootTypeOf<TSchema[K]>
}

export type KeysOfKind<TSchema extends SchemaDefinition, Kind extends RootKind> = {
  [K in keyof TSchema]: TSchema[K] extends { readonly kind: Kind } ? K : never
}[keyof TSchema] &
  string

/** Anything Yjs accepts as a transaction origin that we allow callers to use. */
export type TransactionOrigin = object | string | number | null

// ─── TypedYDoc ───────────────────────────────────────────────────────────────

export class TypedYDoc<TSchema extends SchemaDefinition> {
  readonly ydoc: Y.Doc
  readonly schema: TSchema
  /** Eagerly resolved root types, typed per schema entry. */
  readonly root: RootTypes<TSchema>

  constructor(schema: TSchema, ydoc: Y.Doc = new Y.Doc()) {
    this.schema = schema
    this.ydoc = ydoc
    const resolved = new Map<string, Y.AbstractType<unknown>>()
    for (const [key, spec] of Object.entries(schema)) {
      resolved.set(key, resolveRoot(ydoc, key, spec))
    }
    this.root = Object.freeze(Object.fromEntries(resolved)) as RootTypes<TSchema>
  }

  get clientID(): number {
    return this.ydoc.clientID
  }

  getMap<K extends KeysOfKind<TSchema, 'map'>>(key: K): RootTypes<TSchema>[K] {
    this.assertKind(key, 'map')
    return this.root[key]
  }

  getArray<K extends KeysOfKind<TSchema, 'array'>>(key: K): RootTypes<TSchema>[K] {
    this.assertKind(key, 'array')
    return this.root[key]
  }

  getXmlFragment<K extends KeysOfKind<TSchema, 'xmlFragment'>>(key: K): RootTypes<TSchema>[K] {
    this.assertKind(key, 'xmlFragment')
    return this.root[key]
  }

  getText<K extends KeysOfKind<TSchema, 'text'>>(key: K): RootTypes<TSchema>[K] {
    this.assertKind(key, 'text')
    return this.root[key]
  }

  /** All root types, e.g. as the scope of an UndoManager. */
  rootTypes(): Array<Y.AbstractType<unknown>> {
    return Object.keys(this.schema).map((key) => {
      const type: unknown = this.root[key as keyof TSchema]
      if (!(type instanceof Y.AbstractType)) throw new Error(`Root "${key}" is not a Yjs type`)
      return type as Y.AbstractType<unknown>
    })
  }

  /** Runs `fn` in a single Yjs transaction with a typed root object. Nested calls join the outer transaction. */
  transact<R>(fn: (root: RootTypes<TSchema>, transaction: Y.Transaction) => R, origin: TransactionOrigin = null): R {
    let result: { value: R } | null = null
    this.ydoc.transact((tr) => {
      result = { value: fn(this.root, tr) }
    }, origin)
    if (result === null) throw new Error('Transaction callback did not run')
    return (result as { value: R }).value
  }

  applyUpdate(update: Uint8Array, origin: TransactionOrigin = null): void {
    Y.applyUpdate(this.ydoc, update, origin)
  }

  encodeStateAsUpdate(stateVector?: Uint8Array): Uint8Array {
    return Y.encodeStateAsUpdate(this.ydoc, stateVector)
  }

  encodeStateVector(): Uint8Array {
    return Y.encodeStateVector(this.ydoc)
  }

  onUpdate(listener: (update: Uint8Array, origin: unknown, transaction: Y.Transaction) => void): () => void {
    const handler = (update: Uint8Array, origin: unknown, _doc: Y.Doc, tr: Y.Transaction): void => {
      listener(update, origin, tr)
    }
    this.ydoc.on('update', handler)
    return () => this.ydoc.off('update', handler)
  }

  onAfterTransaction(listener: (transaction: Y.Transaction) => void): () => void {
    const handler = (tr: Y.Transaction): void => listener(tr)
    this.ydoc.on('afterTransaction', handler)
    return () => this.ydoc.off('afterTransaction', handler)
  }

  destroy(): void {
    this.ydoc.destroy()
  }

  private assertKind(key: string, kind: RootKind): void {
    const spec = this.schema[key]
    if (spec === undefined || spec.kind !== kind) {
      throw new Error(`Root "${key}" is declared as ${spec?.kind ?? 'nothing'}, not ${kind}`)
    }
  }
}

function resolveRoot(ydoc: Y.Doc, key: string, spec: RootSpec): Y.AbstractType<unknown> {
  switch (spec.kind) {
    case 'map':
      return ydoc.getMap<unknown>(key) as Y.AbstractType<unknown>
    case 'array':
      return ydoc.getArray<unknown>(key) as Y.AbstractType<unknown>
    case 'xmlFragment':
      return ydoc.getXmlFragment(key) as Y.AbstractType<unknown>
    case 'text':
      return ydoc.getText(key) as Y.AbstractType<unknown>
  }
}
