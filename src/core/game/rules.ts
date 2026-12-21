/** 对局规则常量（rules.rs）：改了就影响平衡的数都在这里。 */

export interface Payout {
  perfect: number;
  perScore: number;
}

export interface Payouts {
  popBalloons: Payout;
  catchTreasure: Payout;
  penguinDig: Payout;
}

export type MinigameKind = 'pop_balloons' | 'catch_treasure' | 'penguin_dig';

export class GameRules {
  startCash = 20_000;
  walkStepInterval = 0.18;
  diceBeat = 1.3;
  placeBeat = 0.8;
  maxBuildingLevel = 5;
  hikeRentMultiplier = 2;
  dropRentDivisor = 2;
  /** 存款月息（原版 02 §8.5）：每月跨月时 `trunc(存款 × (1 + depositRate))`，有贷款者不计。 */
  depositRate = 0.10;
  /** 贷款借期（原版 02 §8.4）：90 天，到期日遇周日/节假日顺延；贷款本身不计息。 */
  loanTermDays = 90;
  stockBaseDrift = 0.002;
  dividendDay = 15;
  dividendRate = 0.015;
  maxPriceHistory = 50;
  couponRefreshTurns = 6;
  handLimit = 15;
  shopSlots = 3;
  shopBuyback = 90;
  mortgagePercent = 50;
  redeemPercent = 110;
  bailPoints = 30;
  villainBailPoints = 300;
  robberDepositPercent = 20;
  thiefPointsPercent = 50;
  poorCashDivisor = 4;
  minigames: Payouts = {
    popBalloons: { perfect: 25, perScore: 4 },
    catchTreasure: { perfect: 20, perScore: 5 },
    penguinDig: { perfect: 6, perScore: 16 },
  };
  lotteryNumbers = 36;
  ticketPrice = 1_000;
  jackpotRate = 0.05;
  liquidationLots = 3;
  auctionStepPercent = 10;
  bigMoneyFloor = 2_000;

  /** 瞬时落格：行走与过场都不占帧（无头测试与 `NM_AUTOROLL`）。 */
  static instant(): GameRules {
    const r = new GameRules();
    r.walkStepInterval = 0;
    r.diceBeat = 0;
    r.placeBeat = 0;
    return r;
  }

  payoutOf(game: MinigameKind): Payout {
    switch (game) {
      case 'pop_balloons':
        return this.minigames.popBalloons;
      case 'catch_treasure':
        return this.minigames.catchTreasure;
      case 'penguin_dig':
        return this.minigames.penguinDig;
      default: {
        const never: never = game;
        throw new Error(`unknown minigame ${String(never)}`);
      }
    }
  }
}
