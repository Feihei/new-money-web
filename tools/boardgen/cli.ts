/**
 * 棋盘生成器命令行：地形轮廓 → 棋盘 JSON → 规则层校验 → 落盘。
 *
 * 用法：
 *   node .tmp/boardgen.mjs            # 生成、校验并写入 public/assets/data/boards
 *   node .tmp/boardgen.mjs --dry      # 只生成与校验，不落盘
 */
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { BoardDef, type RawBoardDef } from '../../src/core/game/board';
import { generateBoard } from './generate';
import { MAPS } from './maps';

const OUT_DIR = resolve(process.cwd(), 'public/assets/data/boards');
const dry = process.argv.includes('--dry');

/** ASCII 预览：环格用首字母，地块用 #。 */
function preview(board: ReturnType<typeof generateBoard>): string {
  const cells: string[] = [];
  const put = (col: number, row: number, ch: string) => cells.push(`${col},${row}=${ch}`);
  for (const t of board.loop) {
    const ch =
      t.type === 'property'
        ? '#'
        : t.type === 'bank'
          ? 'B'
          : t.type === 'coupon'
            ? '$'
            : t.type === 'shop'
              ? 's'
              : t.type === 'company'
                ? 'O'
                : t.type === 'arcade'
                  ? 'A'
                  : t.type === 'jail'
                    ? 'J'
                    : t.type === 'hospital'
                      ? 'H'
                      : t.type === 'road'
                        ? 'r'
                        : t.type === 'fate'
                          ? 'F'
                          : t.type === 'lottery'
                            ? 'L'
                            : t.type === 'magic'
                              ? 'M'
                              : t.type === 'news'
                                ? 'N'
                                : '?';
    put(t.col, t.row, ch);
  }
  for (const l of board.lands) {
    for (let dc = 0; dc < l.size; dc++) {
      for (let dr = 0; dr < l.size; dr++) put(l.col + dc, l.row + dr, '■');
    }
  }
  for (const t of board.loop) {
    for (const b of t.branch?.tiles ?? []) put(b.col, b.row, b.type === 'road' ? 'b' : b.type[0]!.toUpperCase());
  }
  const map = new Map(cells.map((c) => c.split('=')));
  let maxC = 0;
  let maxR = 0;
  for (const t of board.loop) {
    maxC = Math.max(maxC, t.col);
    maxR = Math.max(maxR, t.row);
  }
  for (const l of board.lands) {
    maxC = Math.max(maxC, l.col + l.size - 1);
    maxR = Math.max(maxR, l.row + l.size - 1);
  }
  const lines: string[] = [];
  for (let r = 0; r <= maxR; r++) {
    let line = '';
    for (let c = 0; c <= maxC; c++) line += map.get(`${c},${r}`) ?? '.';
    lines.push(line);
  }
  return lines.join('\n');
}

let failed = 0;
for (const spec of MAPS) {
  const board = generateBoard(spec);
  const def = new BoardDef(board as unknown as RawBoardDef);
  const errs = [...def.validate(), ...def.validateStreets()];
  const kinds = def.tiles.map((t) => t.kind);
  const counts = new Map<string, number>();
  for (const k of kinds) counts.set(k, (counts.get(k) ?? 0) + 1);
  const summary = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `${k}×${n}`)
    .join(' ');

  console.log(`=== ${board.board_name} ===`);
  console.log(`环 ${def.loopLen()} 格 / 地块 ${def.lands.length} 块 / 街 ${Object.keys(board.street_labels).length} 条`);
  console.log(`格型：${summary}`);
  console.log(preview(board));
  if (errs.length) {
    failed++;
    console.log(`✗ 校验未通过（${errs.length} 条）：`);
    for (const e of errs) console.log('   ', e);
  } else {
    console.log('✓ 规则层校验通过');
    if (!dry) {
      const path = resolve(OUT_DIR, `${board.board_name}.json`);
      writeFileSync(path, `${JSON.stringify(board, null, 1)}\n`, 'utf8');
      console.log(`→ 已写入 ${path}`);
    }
  }
  console.log();
}

if (failed) process.exitCode = 1;
