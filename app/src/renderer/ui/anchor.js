/**
 * anchor.js —— 面板展开/收回的锚点选择(纯函数,可单测)。
 *
 * 几何约定(与主进程 win:set-size 的 keep 处理一致):
 *   · 球固定在窗口左上角;
 *   · 展开时若右侧空间不足,改以右缘为锚向左展开(keep='right-top'),
 *     否则默认以左缘为锚(keep='left-top');
 *   · 收回必须复用展开时的同一锚点 —— 否则球会在水平方向漂移
 *     (右缘展开 left 收回会让球左移一个"面板宽 - 球宽"的距离)。
 */

/**
 * 决定展开锚点。
 * @param {{x:number,y:number,width:number}} bounds 当前球/窗 bounds
 * @param {{x:number,width:number}} workArea 所在显示器工作区
 * @param {{width:number}} size 展开后面板尺寸
 * @returns {'left-top'|'right-top'}
 */
export function pickExpandAnchor(bounds, workArea, size) {
  if (!bounds || !workArea || !size) return 'left-top';
  const rightOverflow = bounds.x + bounds.width + size.width > workArea.x + workArea.width;
  return rightOverflow ? 'right-top' : 'left-top';
}
