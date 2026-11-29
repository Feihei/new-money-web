/** DOM 小工具：建节点、清空、格式化。 */

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function clear(node: HTMLElement): void {
  while (node.firstChild) node.removeChild(node.firstChild);
}

export function money(n: number): string {
  const sign = n < 0 ? '-' : '';
  return `${sign}$${Math.abs(Math.round(n)).toLocaleString('en-US')}`;
}

export function cssColor(rgb: readonly number[]): string {
  const r = Math.round((rgb[0] ?? 0) * 255);
  const g = Math.round((rgb[1] ?? 0) * 255);
  const b = Math.round((rgb[2] ?? 0) * 255);
  return `rgb(${r}, ${g}, ${b})`;
}
