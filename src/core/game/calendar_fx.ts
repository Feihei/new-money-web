/**
 * 日历事件（P2b）：圣诞礼物与春节红包。
 *
 * 两者都挂在**玩家回合开始之前**（`OnEnter(TurnStart)`，排在 `begin_turn` 前面）。
 * 一天 = 一轮（原版口径）：日期只在 `DayEnd` 推进，所以新一天的第一个 `TurnStart`
 * 读到的就是新日期；`lastGiftYear/lastEnvelopeYear` 保证同一天只发一次。
 *
 * 三条纪律：
 * - **发过没有要留位**（`GameSession.lastGiftYear/lastEnvelopeYear`）：没有它，读档回到
 *   同一天会再发一轮 —— 与「牌堆顺序必须存索引」同一类账。
 * - **随机性各走专用子流**（`pickGift` / `pickEnvelopeDigit`）：收礼物、抽红包都不许挪动
 *   牌序与骰点，否则同一个种子在节日之后就复现不出同一局。
 * - **不挂 `Pending`**：没人要回答「要不要」，挂一个待决事项只会把回合机停下来；动画是
 *   表现层的事，而且必须可以被跳过。
 */
import type { SysFn } from '../ecs/app';
import type { Entity, World } from '../ecs/world';
import { fourDigits, Rng } from '../rng';
import { dateOf, HolidaySet, type GameDate } from './calendar';
import { briefOf, ItemCards, type CardBrief } from './cards';
import { gainCard } from './hand';
import { Msg } from './msgs';
import { TurnOrder } from './order';
import { GameSession } from './session';
import { Ledger } from './settle';
import { MarketClock } from './stock';

/** 回合开始前发这一天的礼物与红包。两个节日同一天不可能撞（春节在 1–2 月、圣诞在 12 月）。 */
export const deliverCalendarEventsSystem: SysFn = (w) => {
  const session = w.res(GameSession);
  const today = dateOf(w.res(MarketClock).tick, session.epoch);
  deliverGifts(w, session, today);
  deliverEnvelopes(w, session, today);
};

function deliverGifts(w: World, session: GameSession, today: GameDate): void {
  if (today.month !== 12 || today.day !== 25) return;
  if (session.lastGiftYear === today.year) return;
  session.lastGiftYear = today.year;

  const set = w.res(ItemCards).set;
  if (set.cards.length === 0) {
    // 没有道具池就没人收得到礼物。数据错误要在流水里看得见，不走静默成功
    console.warn(`${today.toString()} 的圣诞礼物没有可发的卡：道具池为空`);
    return;
  }
  const rng = w.res(Rng);
  const gifts: { player: Entity; card: CardBrief }[] = [];
  for (const player of present(w)) {
    // 池是整副道具卡（不读货架）：礼物不该被「这一趟没上这款」限制住
    const def = set.cards[rng.pickGift(set.cards.length)]!;
    gainCard(w, player, def.id);
    gifts.push({ player, card: briefOf(def) });
  }
  w.send(Msg.GiftsGiven, { year: today.year, gifts });
}

function deliverEnvelopes(w: World, session: GameSession, today: GameDate): void {
  const start = w.res(HolidaySet).springFestival(today.year);
  // 表外年份：农历节不放假，红包也不发（显式降级路径）
  if (!start) return;
  if (!today.equals(start) || session.lastEnvelopeYear === today.year) return;
  session.lastEnvelopeYear = today.year;

  const ledger = w.res(Ledger);
  const rng = w.res(Rng);
  for (const player of present(w)) {
    // 四位各 0–9，千位也可以是 0 → 0000–9999；0000 是空红包
    const leading = rng.pickEnvelopeDigit();
    const rest: [number, number, number] = [rng.pickEnvelopeDigit(), rng.pickEnvelopeDigit(), rng.pickEnvelopeDigit()];
    const amount = fourDigits(leading, rest);
    // `credit` 对 `<= 0` 本来就是空操作（连 `CashChanged` 都不发），空红包不必再判一次
    ledger.credit(player, amount);
    w.send(Msg.RedEnvelope, { player, amount });
  }
}

/** 还在场上的玩家，按回合序排 —— 顺序定了，同种子的随机流才对齐。 */
function present(w: World): Entity[] {
  const ledger = w.res(Ledger);
  return w.res(TurnOrder).order.filter((p) => !ledger.isBankrupt(p));
}
