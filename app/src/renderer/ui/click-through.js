/** 面板打开或点在角色/控件上时接住鼠标,其余透明区域穿透到桌面。 */
export function shouldIgnoreMouse({ panelOpen, onInteractive, onPet } = {}) {
  if (panelOpen) return false;
  if (onInteractive || onPet) return false;
  return true;
}
