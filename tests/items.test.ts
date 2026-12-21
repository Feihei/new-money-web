import { describe, expect, it } from 'vitest';
import { App } from '../src/core/ecs/app';
import {
  afterUseTool,
  Inventory,
  itemDef,
  itemOccupancy,
  ITEM_DEFS,
  ITEM_KINDS,
  ITEM_LABEL,
  ITEM_PRICE,
  ItemSupply,
  MAX_ITEM_HELD,
  pickRandomPoolTool,
  receiveRandomTool,
  receiveTool,
  returnToolToPool,
  SHOP_TOOL_KINDS,
  type ItemKind,
} from '../src/core/game/items';
import { installCore } from '../src/core/game/world';
import { Rng } from '../src/core/rng';

function worldWithSupply() {
  const app = new App();
  installCore(app);
  const w = app.world;
  w.setRes(new ItemSupply());
  w.setRes(new Rng(7n));
  return w;
}

describe('道具表（05 §1 表驱动）', () => {
  const expected: readonly [ItemKind, number, string, number, number, boolean][] = [
    ['RobotDoll', 1, '机器娃娃', 15, 10, true],
    ['Roadblock', 2, '路障', 30, 10, true],
    ['Mine', 3, '地雷', 25, 10, true],
    ['TimeBomb', 4, '定时炸弹', 25, 10, true],
    ['Motorbike', 5, '机车', 80, 10, true],
    ['Car', 6, '汽车', 150, 10, true],
    ['Missile', 7, '飞弹', 100, 10, true],
    ['RemoteDice', 8, '遥控骰子', 30, 10, true],
    ['RobotWorker', 9, '机器工人', 30, 0, false],
    ['TimeMachine', 10, '时光机', 40, 0, false],
    ['Teleporter', 11, '传送机', 95, 0, false],
    ['Bulldozer', 12, '工程车', 150, 0, false],
    ['Nuke', 13, '核子飞弹', 250, 0, false],
  ];

  it('13 行逐项对齐原版 ID / 名称 / 价格 / 供应池 / 是否上架', () => {
    expect(ITEM_DEFS.length).toBe(13);
    expect(ITEM_KINDS).toEqual(expected.map(([kind]) => kind));
    for (const [kind, id, label, price, supply, shopSell] of expected) {
      const def = itemDef(kind);
      expect(def).toMatchObject({ kind, id, label, price, supply, shopSell });
      expect(ITEM_LABEL[kind]).toBe(label);
      expect(ITEM_PRICE[kind]).toBe(price);
      expect(def.desc.length).toBeGreaterThan(0);
    }
  });

  it('商店货架只卖 ID 1..8，顺序固定；1..8 持有上限均为 9', () => {
    expect(SHOP_TOOL_KINDS).toEqual([
      'RobotDoll',
      'Roadblock',
      'Mine',
      'TimeBomb',
      'Motorbike',
      'Car',
      'Missile',
      'RemoteDice',
    ]);
    expect(MAX_ITEM_HELD).toBe(9);
  });

  it('只有路障/地雷/定时炸弹会变成路面放置物', () => {
    for (const kind of ITEM_KINDS) {
      const occ = itemOccupancy(kind);
      if (kind === 'Roadblock' || kind === 'Mine' || kind === 'TimeBomb') {
        expect(occ).toBe(kind);
      } else {
        expect(occ).toBeUndefined();
      }
    }
  });
});

describe('全局供应池', () => {
  it('新局 1..8 各 10、9..13 无限；按 ID 排序导出', () => {
    const supply = new ItemSupply();
    for (const def of ITEM_DEFS) {
      expect(supply.remaining(def.kind)).toBe(def.supply > 0 ? 10 : Number.POSITIVE_INFINITY);
      expect(supply.pooled(def.kind)).toBe(def.supply > 0);
    }
    expect(supply.entries().map(([k]) => k)).toEqual(SHOP_TOOL_KINDS);
    expect(supply.entries().every(([, n]) => n === 10)).toBe(true);
  });

  it('take 不够不扣、9..13 直接成功；give 封顶初值且忽略 9..13', () => {
    const supply = new ItemSupply();
    expect(supply.take('Mine', 10)).toBe(true);
    expect(supply.remaining('Mine')).toBe(0);
    expect(supply.canTake('Mine')).toBe(false);
    expect(supply.take('Mine')).toBe(false);
    expect(supply.remaining('Mine')).toBe(0);
    supply.give('Mine', 3);
    expect(supply.remaining('Mine')).toBe(3);
    supply.give('Mine', 99);
    expect(supply.remaining('Mine')).toBe(10);
    expect(supply.take('Nuke')).toBe(true);
    expect(supply.remaining('Nuke')).toBe(Number.POSITIVE_INFINITY);
    supply.give('Nuke');
    expect(supply.remaining('Nuke')).toBe(Number.POSITIVE_INFINITY);
  });

  it('restore 恢复有限池；缺省或越界按新局/夹紧处理', () => {
    const supply = new ItemSupply();
    supply.restore([
      ['Roadblock', 2],
      ['Car', 99],
      ['Nuke', 5],
    ]);
    expect(supply.remaining('Roadblock')).toBe(2);
    expect(supply.remaining('Car')).toBe(10);
    expect(supply.remaining('Mine')).toBe(10);
    supply.restore(undefined);
    expect(supply.remaining('Roadblock')).toBe(10);
  });
});

describe('领取 / 归还 / 随机抽取', () => {
  it('receiveTool：满 9 拒收不扣池；池空拒收不扣；成功扣池入库', () => {
    const w = worldWithSupply();
    const p = w.spawn(new Inventory());
    const inv = w.get(p, Inventory)!;
    const supply = w.res(ItemSupply);
    inv.gain('Mine', MAX_ITEM_HELD);
    expect(receiveTool(w, p, 'Mine')).toBe(false);
    expect(supply.remaining('Mine')).toBe(10);
    expect(inv.count('Mine')).toBe(9);

    expect(receiveTool(w, p, 'Motorbike')).toBe(true);
    expect(inv.count('Motorbike')).toBe(1);
    expect(supply.remaining('Motorbike')).toBe(9);

    supply.take('Car', 10);
    expect(receiveTool(w, p, 'Car')).toBe(false);
    expect(inv.count('Car')).toBe(0);
  });

  it('afterUseTool：库存 -1，1..8 还池，9..13 消失；returnToolToPool 只还池', () => {
    const w = worldWithSupply();
    const p = w.spawn(new Inventory());
    const inv = w.get(p, Inventory)!;
    const supply = w.res(ItemSupply);
    inv.gain('Nuke', 1);
    inv.gain('Car', 1);
    supply.take('Car', 2);
    const poolBefore = supply.remaining('Car');
    expect(afterUseTool(w, p, 'Nuke')).toBe(true);
    expect(inv.count('Nuke')).toBe(0);
    expect(supply.remaining('Nuke')).toBe(Number.POSITIVE_INFINITY);
    expect(afterUseTool(w, p, 'Car')).toBe(true);
    expect(inv.count('Car')).toBe(0);
    expect(supply.remaining('Car')).toBe(poolBefore + 1);
    expect(returnToolToPool(w, 'Car')).toBeUndefined();
    expect(supply.remaining('Car')).toBe(poolBefore + 2);
  });

  it('随机道具：池空返回 undefined 且不消耗随机流；只有一种时必中该种', () => {
    const w = worldWithSupply();
    const p = w.spawn(new Inventory());
    const supply = w.res(ItemSupply);
    const rng = w.res(Rng);
    for (const kind of SHOP_TOOL_KINDS) supply.take(kind, 10);
    const before = { ...rng.positions() };
    expect(pickRandomPoolTool(w, rng)).toBeUndefined();
    expect(receiveRandomTool(w, p, rng)).toBeUndefined();
    expect(rng.positions()).toEqual(before);
    expect(rng.positions().loot).toBe(before.loot);

    supply.give('Motorbike', 2);
    const picked = receiveRandomTool(w, p, rng);
    expect(picked).toBe('Motorbike');
    expect(w.get(p, Inventory)!.count('Motorbike')).toBe(1);
    expect(supply.remaining('Motorbike')).toBe(1);
  });

  it('Inventory.starting 送 6 种基础道具；gain 夹到 9', () => {
    const start = Inventory.starting();
    expect(start.entries()).toEqual([
      ['RobotDoll', 1],
      ['Roadblock', 1],
      ['Mine', 1],
      ['TimeBomb', 1],
      ['RemoteDice', 1],
      ['RobotWorker', 1],
    ]);
    expect(start.gain('Mine', 20)).toBe(9);
    expect(start.count('Mine')).toBe(9);
  });
});
