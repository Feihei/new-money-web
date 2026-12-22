/**
 * 棋盘地图定义：地形轮廓 → 直线街 → 街区。
 *
 * 每张盘都是「八段闭合轮廓」：4 条正交大街 + 4 段斜街。
 * 斜街不是一律 45°——坡度可以是 26.6°（(2,1)/(1,2) 步）也可以是 63.4°，
 * 拐角处的转折角因此自由混用；轮廓顶点的位移按最大公约数约分，
 * 约分出来的整向量就是这条街的「一步走多远」。
 * 大街长短也不一样（5~7 步不等），整张盘才不像模具压出来的。
 *
 * 经济数据（街名、地价、租金表、升级价、设施收费）沿用原盘，只有形状和排布变了。
 */
import type { FeeDef } from '../../src/core/game/board';
import type { MapSpec } from './generate';

const MALL_FEE: FeeDef = {
  random_amount: { sides: 6, tiers: [300, 600, 900, 1200, 1800, 2400] },
};

const FACILITY_FEES = {
  mall: MALL_FEE,
  hotel: { random_stay: { sides: 4, per_day: 800 } },
  gas_station: { per_step: { rate: 150, requires_mount: true } },
};

/**
 * 上海盘：外滩—陆家嘴一线。
 * 轮廓（顺时针）：上街 → 右上斜街 → 右街 → 右下斜街 → 下街 → 左下斜街 → 左街 → 左上斜街。
 * 坡度混用：右上 63.4°、右下 26.6°、左下 63.4°、左上 26.6°，转折角不再一律 45°。
 * 大街 6~7 步、斜街 6 步，长短不齐；西边探监、东边探病伸进市中心。
 */
export const SHANGHAI: MapSpec = {
  name: 'shanghai',
  startCash: 200000,
  cellSize: 2,
  cols: 29,
  rows: 29,
  // 轮廓顶点（顺时针）：上街 → 右上斜街 → 右街 → 右下斜街 → 下街 → 左下斜街 → 左街 → 左上斜街
  outline: [
    { col: 15, row: 1 },
    { col: 21, row: 1 },
    { col: 27, row: 13 },
    { col: 27, row: 20 },
    { col: 15, row: 26 },
    { col: 10, row: 26 },
    { col: 3, row: 12 },
    { col: 3, row: 7 },
  ],
  startAt: { col: 15, row: 1 },
  segments: [
    {
      street: {
        key: 'yangpu',
        label: '杨浦路',
        price: 9000,
        rent: [360, 1080, 2520, 5040, 8640, 14400],
        upgradeCost: 4500,
        landType: 'residential',
        cells: 4,
      },
      mids: [{ kind: 'coupon', name: '点券箱', data: { coupon: 30, refresh: 6 } }],
    },
    {
      // 右上斜街：63.4° 的陡坡，一步跨一列，沿坡排一列楼
      street: {
        key: 'jingan',
        label: '静安路',
        price: 12000,
        rent: [480, 1440, 3360, 6720, 11520, 19200],
        upgradeCost: 6000,
        landType: 'residential',
        cells: 4,
      },
      mids: [{ kind: 'shop', name: '南京东路百货', data: { stock: 'stock_004' } }],
    },
    {
      street: {
        key: 'bund',
        label: '外滩街',
        price: 16000,
        rent: [640, 1920, 4480, 8960, 15360, 25600],
        upgradeCost: 8000,
        landType: 'residential',
        cells: 4,
      },
      mids: [
        { kind: 'coupon', name: '点券箱', data: { coupon: 10, refresh: 6 } },
        {
          kind: 'company',
          name: '申城科技',
          data: {
            stock: 'stock_001',
            fee: { per_step: { rate: 120, requires_mount: false } },
          },
        },
      ],
    },
    {
      // 右下斜街：26.6° 的浅坡，一步跨两列
      street: {
        key: 'xuhui',
        label: '徐汇路',
        price: 14000,
        rent: [560, 1680, 3920, 7840, 13440, 22400],
        upgradeCost: 7000,
        landType: 'residential',
        cells: 4,
      },
      mids: [{ kind: 'fate', name: '命运' }],
    },
    {
      // 下街：黄浦路的 2×2 商业地，正交的单位街上才放得下
      street: {
        key: 'huangpu',
        label: '黄浦路',
        price: 26000,
        rent: [1040, 3120, 7280, 14560, 24960, 41600],
        upgradeCost: 13000,
        landType: 'commercial',
        cells: 2,
      },
      mids: [
        { kind: 'arcade', name: '外滩游乐场' },
        { kind: 'coupon', name: '点券箱', data: { coupon: 50, refresh: 6 } },
      ],
    },
    {
      street: {
        key: 'pudong',
        label: '浦东路',
        price: 11000,
        rent: [440, 1320, 3080, 6160, 10560, 17600],
        upgradeCost: 5500,
        landType: 'residential',
        cells: 4,
      },
      mids: [
        { kind: 'magic', name: '魔法屋' },
        { kind: 'road', name: '街口' },
      ],
    },
    {
      street: {
        key: 'hongkou',
        label: '虹口路',
        price: 12000,
        rent: [480, 1440, 3360, 6720, 11520, 19200],
        upgradeCost: 6000,
        landType: 'commercial',
        cells: 2,
        buildingKind: 'mall',
        fee: MALL_FEE,
      },
      mids: [
        // 看守所：支线接入点，支线一路伸进市中心
        { kind: 'jail', name: '看守所' },
        {
          kind: 'company',
          name: '浦江地产',
          data: {
            stock: 'stock_002',
            fee: { random_stay: { sides: 6, per_day: 400 } },
          },
        },
      ],
    },
    {
      street: {
        key: 'lujiazui',
        label: '陆家嘴街',
        price: 18000,
        rent: [720, 2160, 5040, 10080, 17280, 28800],
        upgradeCost: 9000,
        landType: 'residential',
        cells: 4,
      },
      mids: [{ kind: 'shop', name: '豫园百货', data: { stock: 'stock_003' } }],
    },
  ],
  corners: [
    { kind: 'road', name: '街口' },
    { kind: 'news', name: '新闻中心' },
    { kind: 'lottery', name: '彩票中心' },
    // 仁济医院：支线接入点，从南边拐角向北探进市中心
    { kind: 'hospital', name: '仁济医院' },
    { kind: 'road', name: '街口' },
    { kind: 'fate', name: '命运' },
    { kind: 'road', name: '街口' },
    { kind: 'bank', name: '上海银行' },
  ],
  branches: [
    {
      at: { col: 3, row: 9 },
      kind: 'jail',
      dir: { col: 1, row: 0 },
      length: 4,
      endName: '看守所',
      roadName: '探监路',
    },
    {
      at: { col: 15, row: 26 },
      kind: 'hospital',
      dir: { col: 0, row: -1 },
      length: 4,
      endName: '仁济医院',
      roadName: '探病路',
    },
  ],
  facilityFees: FACILITY_FEES,
};

/**
 * 雾港盘：同样的骨架，换一套地形——
 * 斜街坡度跟上海盘正好互补（右上 26.6°、右下 63.4°、左下 26.6°、左上 63.4°），
 * 长街放在东南角、切角放在西北角，两盘一眼能看出不是同一张图。
 */
export const FOGPORT: MapSpec = {
  name: 'fogport',
  startCash: 150000,
  cellSize: 2,
  cols: 30,
  rows: 29,
  outline: [
    { col: 7, row: 1 },
    { col: 13, row: 1 },
    { col: 27, row: 8 },
    { col: 27, row: 12 },
    { col: 20, row: 26 },
    { col: 15, row: 26 },
    { col: 1, row: 19 },
    { col: 1, row: 13 },
  ],
  startAt: { col: 7, row: 1 },
  segments: [
    {
      street: {
        key: 'oldport',
        label: '老码头街',
        price: 7000,
        rent: [280, 840, 1960, 3920, 6720, 11200],
        upgradeCost: 3500,
        landType: 'residential',
        cells: 4,
      },
      mids: [{ kind: 'coupon', name: '点券箱', data: { coupon: 30, refresh: 6 } }],
    },
    {
      // 右上斜街：26.6° 的浅坡，一步跨两列
      street: {
        key: 'clocktower',
        label: '钟楼街',
        price: 9000,
        rent: [360, 1080, 2520, 5040, 8640, 14400],
        upgradeCost: 4500,
        landType: 'residential',
        cells: 4,
      },
      mids: [
        { kind: 'shop', name: '码头百货', data: { stock: 'stock_003' } },
        {
          kind: 'company',
          name: '雾港航运',
          data: {
            stock: 'stock_001',
            fee: { per_step: { rate: 140, requires_mount: false } },
          },
        },
      ],
    },
    {
      // 右街：铁桥路的 2×2 商业地，正交的单位街上才放得下
      street: {
        key: 'ironbridge',
        label: '铁桥路',
        price: 17000,
        rent: [680, 2040, 4760, 9520, 16320, 27200],
        upgradeCost: 8500,
        landType: 'commercial',
        cells: 2,
      },
      mids: [{ kind: 'arcade', name: '雾港游乐场' }],
    },
    {
      // 右下斜街：63.4° 的陡坡
      street: {
        key: 'tidebay',
        label: '潮汐路',
        price: 8000,
        rent: [320, 960, 2240, 4480, 7680, 12800],
        upgradeCost: 4000,
        landType: 'residential',
        cells: 4,
      },
      mids: [
        { kind: 'coupon', name: '点券箱', data: { coupon: 10, refresh: 6 } },
        { kind: 'magic', name: '魔法屋' },
      ],
    },
    {
      street: {
        key: 'eastbank',
        label: '东岸街',
        price: 14000,
        rent: [560, 1680, 3920, 7840, 13440, 22400],
        upgradeCost: 7000,
        landType: 'commercial',
        cells: 2,
        buildingKind: 'mall',
        fee: MALL_FEE,
      },
      mids: [
        { kind: 'coupon', name: '点券箱', data: { coupon: 50, refresh: 6 } },
        { kind: 'road', name: '街口' },
      ],
    },
    {
      street: {
        key: 'cloudstair',
        label: '云梯路',
        price: 10000,
        rent: [400, 1200, 2800, 5600, 9600, 16000],
        upgradeCost: 5000,
        landType: 'residential',
        cells: 4,
      },
      mids: [
        {
          kind: 'company',
          name: '雾港地产',
          data: {
            stock: 'stock_002',
            fee: { random_stay: { sides: 6, per_day: 420 } },
          },
        },
        { kind: 'fate', name: '命运' },
      ],
    },
    {
      street: {
        key: 'southgate',
        label: '南屏街',
        price: 7500,
        rent: [300, 900, 2100, 4200, 7200, 12000],
        upgradeCost: 3750,
        landType: 'residential',
        cells: 4,
      },
      mids: [
        // 看守所：支线接入点，支线一路伸进市中心
        { kind: 'jail', name: '看守所' },
      ],
    },
    {
      street: {
        key: 'central',
        label: '中央街',
        price: 12000,
        rent: [480, 1440, 3360, 6720, 11520, 19200],
        upgradeCost: 6000,
        landType: 'residential',
        cells: 4,
      },
      mids: [{ kind: 'shop', name: '潮汐百货', data: { stock: 'stock_004' } }],
    },
  ],
  corners: [
    { kind: 'road', name: '街口' },
    { kind: 'news', name: '新闻中心' },
    { kind: 'lottery', name: '彩票中心' },
    // 雾港医院：支线接入点，从南边拐角向北探进市中心
    { kind: 'hospital', name: '雾港医院' },
    { kind: 'road', name: '街口' },
    { kind: 'fate', name: '命运' },
    { kind: 'road', name: '街口' },
    { kind: 'bank', name: '雾港银行' },
  ],
  branches: [
    {
      at: { col: 1, row: 14 },
      kind: 'jail',
      dir: { col: 1, row: 0 },
      length: 4,
      endName: '看守所',
      roadName: '探监路',
    },
    {
      at: { col: 20, row: 26 },
      kind: 'hospital',
      dir: { col: 0, row: -1 },
      length: 4,
      endName: '雾港医院',
      roadName: '探病路',
    },
  ],
  facilityFees: FACILITY_FEES,
};

export const MAPS: MapSpec[] = [SHANGHAI, FOGPORT];
