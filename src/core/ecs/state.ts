/** 状态机令牌与格子（Bevy `States` / `NextState` 的替身）。 */
export class StateDef<T extends string> {
  constructor(
    readonly name: string,
    readonly initial: T,
  ) {}
}

export interface StateCell<T> {
  current: T;
  pending: T;
}
