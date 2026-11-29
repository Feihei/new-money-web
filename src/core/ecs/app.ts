import type { MessageType } from './messages';
import { StateDef } from './state';
import { World, type CompType } from './world';

export { StateDef } from './state';

export class Time {
  delta = 0;
  elapsed = 0;
}

export type RunCond = (w: World) => boolean;

export type SysFn = (w: World, rt: SystemRuntime) => void;

/** 每个 system 实例一份：消息游标与 `Local`。 */
export class SystemRuntime {
  private cursors = new Map<unknown, number>();
  private locals = new Map<unknown, unknown>();

  constructor(private readonly w: World) {}

  /** 读本 system 还没读过的消息（同帧先读后写取不到，见 Messages 注释）。 */
  read<T>(type: MessageType<T>): T[] {
    const cursor = this.cursors.get(type) ?? 0;
    const [msgs, next] = this.w.messages.read(type, cursor);
    this.cursors.set(type, next);
    return msgs;
  }

  local<T>(slot: unknown, init: () => T): T {
    let v = this.locals.get(slot) as T | undefined;
    if (v === undefined) {
      v = init();
      this.locals.set(slot, v);
    }
    return v;
  }
}

export class SystemDef {
  readonly conditions: RunCond[] = [];

  constructor(
    readonly name: string,
    readonly fn: SysFn,
  ) {}

  runIf(cond: RunCond): this {
    this.conditions.push(cond);
    return this;
  }
}

export function sys(name: string, fn: SysFn): SystemDef {
  return new SystemDef(name, fn);
}

/** 严格顺序的一组 system；**不插 sync point**（Bevy `.chain()` 语义，坑 43）。 */
export class GroupDef {
  constructor(readonly systems: SystemDef[]) {}

  runIf(cond: RunCond): this {
    for (const s of this.systems) s.runIf(cond);
    return this;
  }
}

export function chain(...defs: (SystemDef | GroupDef)[]): GroupDef {
  const flat: SystemDef[] = [];
  for (const d of defs) flat.push(...(d instanceof GroupDef ? d.systems : [d]));
  return new GroupDef(flat);
}

/** 并行元组：本移植单线程执行、按注册顺序（Bevy 的「顺序不可知」收敛成固定顺序）。 */
export function par(...defs: (SystemDef | GroupDef)[]): GroupDef {
  return chain(...defs);
}

/**
 * 初始状态**不触发** OnEnter（Bevy 行为，core 的 Boot 也正是这么绕开的）。
 */
export function inState<T extends string>(def: StateDef<T>, value: T): RunCond {
  return (w) => w.state(def).current === value;
}

export function resourceExists(type: CompType<unknown>): RunCond {
  return (w) => w.hasRes(type);
}

export function not(cond: RunCond): RunCond {
  return (w) => !cond(w);
}

export type ScheduleLabel = 'First' | 'PreUpdate' | 'Update' | 'Last';

type StoredLabel = string;

function enterKey(def: StateDef<string>, value: string): StoredLabel {
  return `enter:${def.name}:${value}`;
}

function exitKey(def: StateDef<string>, value: string): StoredLabel {
  return `exit:${def.name}:${value}`;
}

export function OnEnter<T extends string>(def: StateDef<T>, value: T): StoredLabel {
  return enterKey(def as StateDef<string>, value);
}

export function OnExit<T extends string>(def: StateDef<T>, value: T): StoredLabel {
  return exitKey(def as StateDef<string>, value);
}

export class App {
  readonly world = new World();
  readonly time = new Time();
  private readonly schedules = new Map<StoredLabel, GroupDef[]>();
  private readonly states: StateDef<string>[] = [];
  private readonly runtimes = new WeakMap<SystemDef, SystemRuntime>();

  constructor() {
    this.world.insertRes(Time, this.time);
  }

  initState<T extends string>(def: StateDef<T>): void {
    if (this.states.includes(def as StateDef<string>)) return;
    this.states.push(def as StateDef<string>);
    this.world.state(def);
  }

  addSystems(label: ScheduleLabel | StoredLabel, ...items: (SystemDef | GroupDef)[]): void {
    let list = this.schedules.get(label);
    if (!list) {
      list = [];
      this.schedules.set(label, list);
    }
    for (const item of items) list.push(item instanceof GroupDef ? item : new GroupDef([item]));
  }

  state<T extends string>(def: StateDef<T>): T {
    return this.world.state(def).current;
  }

  /** `ResMut<NextState<T>>` 的替身。 */
  nextState<T extends string>(def: StateDef<T>): { set(v: T): void } {
    const cell = this.world.state(def);
    return {
      set(v: T) {
        cell.pending = v;
      },
    };
  }

  /** 一次 Update：First → PreUpdate → 状态转移 → Update → Last，逐段 flush。 */
  update(dt = 1 / 60): void {
    this.time.delta = dt;
    this.time.elapsed += dt;

    this.runLabel('First');
    this.world.cmd.flush();
    this.runLabel('PreUpdate');
    this.world.cmd.flush();

    this.applyStateTransitions();

    this.runLabel('Update');
    this.world.cmd.flush();
    this.runLabel('Last');
    this.world.cmd.flush();

    this.world.messages.age();
  }

  private applyStateTransitions(): void {
    for (const def of this.states) {
      const cell = this.world.state(def);
      if (cell.pending === cell.current) continue;
      this.runLabel(exitKey(def, cell.current));
      this.world.cmd.flush();
      cell.current = cell.pending;
      this.runLabel(enterKey(def, cell.current));
      this.world.cmd.flush();
    }
  }

  private runLabel(label: StoredLabel): void {
    const list = this.schedules.get(label);
    if (!list) return;
    for (const group of list) {
      for (const s of group.systems) {
        if (!s.conditions.every((c) => c(this.world))) continue;
        s.fn(this.world, this.runtimeFor(s));
      }
    }
  }

  private runtimeFor(s: SystemDef): SystemRuntime {
    let rt = this.runtimes.get(s);
    if (!rt) {
      rt = new SystemRuntime(this.world);
      this.runtimes.set(s, rt);
    }
    return rt;
  }

  /** 系统侧写消息的入口（`MessageWriter`）。 */
  send<T>(type: MessageType<T>, msg: T): void {
    this.world.send(type, msg);
  }
}
