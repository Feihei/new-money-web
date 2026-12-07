import { GameController } from './app/controller';
import { BoardScene } from './render/board-scene';

const canvas = document.getElementById('board');
const root = document.getElementById('ui-root');
if (!(canvas instanceof HTMLCanvasElement)) throw new Error('index.html 缺少 #board');
if (!root) throw new Error('index.html 缺少 #ui-root');

const scene = new BoardScene(canvas);
if (import.meta.env.DEV) {
  // 开发用只读把手：核对场景里到底挂上了哪些素材（构建产物里没有这一段）。
  (window as unknown as Record<string, unknown>).__nmScene = scene;
}
const controller = new GameController(scene, root, canvas);
controller.showMenu();

let last = performance.now();
function loop(now: number): void {
  const dt = Math.min((now - last) / 1000, 0.1);
  last = now;
  controller.frame(dt);
  requestAnimationFrame(loop);
}
requestAnimationFrame(loop);

console.info('[new-money-web] boot ok');
