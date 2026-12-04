const defaults = {
  simple: { width: 520, height: 380, minWidth: 440, minHeight: 320 },
  full: { width: 1040, height: 820, minWidth: 560, minHeight: 600 },
  dialog: { width: 740, height: 740, minWidth: 560, minHeight: 560 },
};
function startupMode(settings) {
  return ['simple', 'full'].includes(settings.startupInterfaceMode) ? settings.startupInterfaceMode
    : settings.interfaceMode === 'simple' ? 'simple' : 'full';
}
function initialWindowOptions(mode, screen) {
  const size = defaults[mode === 'simple' ? 'simple' : 'full'];
  const area = screen.getPrimaryDisplay().workArea;
  return { width: Math.min(size.width, area.width), height: Math.min(size.height, area.height),
    minWidth: Math.min(size.minWidth, area.width), minHeight: Math.min(size.minHeight, area.height) };
}
class WindowLayout {
  constructor(window, screen, mode) {
    this.window = window; this.screen = screen; this.mode = mode === 'simple' ? 'simple' : 'full';
    this.saved = {}; this.expanded = false;
  }
  capture() { return { ...this.window.getNormalBounds(), maximized: this.window.isMaximized() }; }
  apply(kind, saved) {
    const window = this.window;
    if (window.isDestroyed()) return;
    const current = window.getNormalBounds(), area = this.screen.getDisplayMatching(current).workArea;
    const size = defaults[kind];
    const width = Math.min(Math.max(saved?.width || size.width, size.minWidth), area.width);
    const height = Math.min(Math.max(saved?.height || size.height, size.minHeight), area.height);
    const x = Math.max(area.x, Math.min(saved?.x ?? Math.round(current.x + (current.width - width) / 2), area.x + area.width - width));
    const y = Math.max(area.y, Math.min(saved?.y ?? Math.round(current.y + (current.height - height) / 2), area.y + area.height - height));
    if (window.isMaximized()) window.unmaximize();
    window.setMinimumSize(Math.min(size.minWidth, area.width), Math.min(size.minHeight, area.height));
    window.setBounds({ x, y, width, height });
    if (saved?.maximized) window.maximize();
  }
  setMode(mode) {
    if (!['full', 'simple'].includes(mode) || mode === this.mode) return;
    this.saved[this.mode] = this.expanded ? this.compact : this.capture();
    this.mode = mode; this.expanded = false;
    this.apply(mode, this.saved[mode]);
  }
  setExpanded(open) {
    if (this.mode !== 'simple' || this.expanded === open) return;
    if (open) { this.compact = this.capture(); this.expanded = true; this.apply('dialog'); }
    else { this.expanded = false; this.apply('simple', this.compact); }
  }
}
module.exports = { WindowLayout, initialWindowOptions, startupMode };
