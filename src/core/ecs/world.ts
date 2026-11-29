/** Bevy 组件的替代：以构造函数作类型标识。 */
import { Messages, type MessageType } from './messages';
import type { StateCell, StateDef } from './state';

export type CompType<T = object> = new (...args: never[]) => T;

export type Entity = number;

interface EntityRec {
  alive: boolean;
  comps: Map<CompType<unknown>, object>;
}

export interface QueryOptions {
  with?: readonly CompType<unknown>[];
  without?: readonly CompType<unknown>[];
}

export type QueryRow = [Entity, ...object[]];

function matches(w: World, e: Entity, opts: QueryOptions | undefined): boolean {
  if (opts?.with) for (const t of opts.with) if (!w.has(e, t)) return false;
  if (opts?.without) for (const t of opts.without) if (w.has(e, t)) return false;
  return true;
}

/** 世界的全部状态：实体/组件、资源、命令队列。 */
export class World {
  private recs: EntityRec[] = [];
  private resources = new Map<CompType<unknown>, unknown>();
  private keyed = new Map<unknown, unknown>();
  readonly messages = new Messages();
  readonly cmd: Commands;

  constructor() {
    this.cmd = new Commands(this);
  }

  /** 即时发消息（core 的 `MessageWriter::write`）。 */
  send<T>(type: MessageType<T>, msg: T): void {
    this.messages.send(type, msg);
  }

  // ---- 实体 ----

  /** 立即建实体（装配与测试夹具用；系统里请走 `cmd.spawn`）。 */
  spawn(...comps: object[]): Entity {
    const e = this.reserveEntity();
    this.recs[e]!.alive = true;
    for (const c of comps) this.set(e, c);
    return e;
  }

  reserveEntity(): Entity {
    this.recs.push({ alive: false, comps: new Map() });
    return this.recs.length - 1;
  }

  markAlive(e: Entity): void {
    const rec = this.recs[e];
    if (rec) rec.alive = true;
  }

  despawn(e: Entity): void {
    const rec = this.recs[e];
    if (!rec) return;
    rec.alive = false;
    rec.comps.clear();
  }

  isAlive(e: Entity): boolean {
    return this.recs[e]?.alive ?? false;
  }

  get<T>(e: Entity, type: CompType<T>): T | undefined {
    const rec = this.recs[e];
    if (!rec?.alive) return undefined;
    return rec.comps.get(type as CompType<unknown>) as T | undefined;
  }

  has(e: Entity, type: CompType<unknown>): boolean {
    const rec = this.recs[e];
    return rec?.alive === true && rec.comps.has(type);
  }

  /** 按实例的构造函数落桶；同名类型即覆盖（Bevy `insert` 语义）。 */
  set(e: Entity, comp: object): void {
    const rec = this.recs[e];
    if (!rec?.alive) throw new Error(`set on dead entity ${e}`);
    rec.comps.set(comp.constructor as CompType<unknown>, comp);
  }

  remove(e: Entity, type: CompType<unknown>): void {
    this.recs[e]?.comps.delete(type);
  }

  /** 存活实体，按创建顺序（Bevy 的 archetype 顺序在单一组件上等价于此）。 */
  entities(opts?: QueryOptions): Entity[] {
    const out: Entity[] = [];
    for (let e = 0; e < this.recs.length; e++) {
      if (this.recs[e]!.alive && matches(this, e, opts)) out.push(e);
    }
    return out;
  }

  q1<T1>(a: CompType<T1>, opts?: QueryOptions): [Entity, T1][] {
    return this.query([a], opts) as [Entity, T1][];
  }

  q2<T1, T2>(a: CompType<T1>, b: CompType<T2>, opts?: QueryOptions): [Entity, T1, T2][] {
    return this.query([a, b], opts) as [Entity, T1, T2][];
  }

  q3<T1, T2, T3>(
    a: CompType<T1>,
    b: CompType<T2>,
    c: CompType<T3>,
    opts?: QueryOptions,
  ): [Entity, T1, T2, T3][] {
    return this.query([a, b, c], opts) as [Entity, T1, T2, T3][];
  }

  q4<T1, T2, T3, T4>(
    a: CompType<T1>,
    b: CompType<T2>,
    c: CompType<T3>,
    d: CompType<T4>,
    opts?: QueryOptions,
  ): [Entity, T1, T2, T3, T4][] {
    return this.query([a, b, c, d], opts) as [Entity, T1, T2, T3, T4][];
  }

  private query(types: readonly CompType<unknown>[], opts?: QueryOptions): QueryRow[] {
    const out: QueryRow[] = [];
    for (let e = 0; e < this.recs.length; e++) {
      const rec = this.recs[e]!;
      if (!rec.alive || !matches(this, e, opts)) continue;
      let ok = true;
      for (const t of types) if (!rec.comps.has(t)) { ok = false; break; }
      if (!ok) continue;
      out.push([e, ...types.map((t) => rec.comps.get(t)!)]);
    }
    return out;
  }

  // ---- 资源 ----

  /** 按实例落桶；返回落进去的值（`init_resource` 语义）。 */
  setRes<T extends object>(value: T): T {
    this.resources.set(value.constructor as CompType<unknown>, value);
    return value;
  }

  insertRes(key: CompType<unknown>, value: unknown): void {
    this.resources.set(key, value);
  }

  res<T>(type: CompType<T>): T {
    const v = this.resources.get(type as CompType<unknown>);
    if (v === undefined) throw new Error(`resource missing: ${type.name}`);
    return v as T;
  }

  tryRes<T>(type: CompType<T>): T | undefined {
    return this.resources.get(type as CompType<unknown>) as T | undefined;
  }

  removeRes(type: CompType<unknown>): void {
    this.resources.delete(type);
  }

  hasRes(type: CompType<unknown>): boolean {
    return this.resources.has(type);
  }

  /** 状态格（`Res<State<T>>` 与 `ResMut<NextState<T>>` 的同一份存储）。 */
  state<T extends string>(def: StateDef<T>): StateCell<T> {
    return this.keyedGet<StateCell<T>>(def, () => ({ current: def.initial, pending: def.initial }));
  }

  /** 非构造函数作键的存储（状态机令牌等）。 */
  keyedGet<T>(key: unknown, init: () => T): T {
    let v = this.keyed.get(key) as T | undefined;
    if (v === undefined) {
      v = init();
      this.keyed.set(key, v);
    }
    return v;
  }
}

type CmdOp =
  | { kind: 'spawn'; e: Entity; comps: object[] }
  | { kind: 'insert'; e: Entity; comps: object[] }
  | { kind: 'remove'; e: Entity; type: CompType<unknown> }
  | { kind: 'despawn'; e: Entity }
  | { kind: 'insertRes'; type: CompType<unknown>; value: unknown }
  | { kind: 'removeRes'; type: CompType<unknown> };

/**
 * 延迟写入。**只在 sync point 落地**（schedule 末、状态转移前后），
 * 所以 `.chain()` 的前一个 system 写下的东西，后一个同链 system 读不到（ARCHITECTURE 坑 43）。
 */
export class Commands {
  private ops: CmdOp[] = [];

  constructor(private readonly w: World) {}

  spawn(...comps: object[]): Entity {
    const e = this.w.reserveEntity();
    this.ops.push({ kind: 'spawn', e, comps });
    return e;
  }

  insert(e: Entity, ...comps: object[]): void {
    this.ops.push({ kind: 'insert', e, comps });
  }

  remove(e: Entity, type: CompType<unknown>): void {
    this.ops.push({ kind: 'remove', e, type });
  }

  despawn(e: Entity): void {
    this.ops.push({ kind: 'despawn', e });
  }

  insertRes<T extends object>(value: T): void {
    this.ops.push({ kind: 'insertRes', type: value.constructor as CompType<unknown>, value });
  }

  insertResAs(type: CompType<unknown>, value: unknown): void {
    this.ops.push({ kind: 'insertRes', type, value });
  }

  removeRes(type: CompType<unknown>): void {
    this.ops.push({ kind: 'removeRes', type });
  }

  flush(): void {
    if (this.ops.length === 0) return;
    const ops = this.ops;
    this.ops = [];
    for (const op of ops) {
      switch (op.kind) {
        case 'spawn':
          this.w.markAlive(op.e);
          for (const c of op.comps) this.w.set(op.e, c);
          break;
        case 'insert':
          if (this.w.isAlive(op.e)) for (const c of op.comps) this.w.set(op.e, c);
          break;
        case 'remove':
          if (this.w.isAlive(op.e)) this.w.remove(op.e, op.type);
          break;
        case 'despawn':
          this.w.despawn(op.e);
          break;
        case 'insertRes':
          this.w.insertRes(op.type, op.value);
          break;
        case 'removeRes':
          this.w.removeRes(op.type);
          break;
      }
    }
  }
}
