/** 对局元信息（`turn::GameSession` 的切片）：回合计数、种子、开局日期、物价指数。 */
import { EPOCH_YEAR, GameDate } from './calendar';

export class GameSession {
  turnCount = 0;
  priceIndex = 1;

  constructor(
    readonly seed: bigint,
    readonly epoch: GameDate = new GameDate(EPOCH_YEAR, 1, 1),
  ) {}
}
