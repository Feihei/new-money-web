// 共享标识与枚举：与 Rust 规则层一一对应，但用 TS 的窄类型表达。

export type PlayerId = number;
export type LandId = number;
export type StockId = number;
export type CardId = number;
export type TileIndex = number;

/** 绕行方向（转向卡翻的是这个，不是棋盘）。 */
export type Heading = 'Forward' | 'Backward';

/** 大富翁的四种载具只影响骰子颗数（P5）。 */
export type Mount = 'Foot' | 'Bike' | 'Car';

/** 棋子此刻属于哪种行动者（玩家 / 四大恶人）。 */
export type MoverKind = 'Player' | 'Villain';
