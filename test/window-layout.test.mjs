import test from 'node:test';
import assert from 'node:assert/strict';
import { WindowLayout, initialWindowOptions, startupMode } from '../desktop/window-layout.cjs';

test('explicit startup preference overrides the last mode, remember retains it', () => {
  assert.equal(startupMode({ interfaceMode: 'full', startupInterfaceMode: 'simple' }), 'simple');
  assert.equal(startupMode({ interfaceMode: 'simple', startupInterfaceMode: 'full' }), 'full');
  assert.equal(startupMode({ interfaceMode: 'simple', startupInterfaceMode: 'remember' }), 'simple');
  assert.equal(startupMode({}), 'full');
});

function fixture(area = { x: 0, y: 0, width: 1920, height: 1040 }) {
  const screen = { getPrimaryDisplay: () => ({ workArea: area }), getDisplayMatching: () => ({ workArea: area }) };
  const window = {
    bounds: { x: 200, y: 100, width: 1100, height: 850 }, maximized: false,
    isDestroyed: () => false, getNormalBounds() { return { ...this.bounds }; },
    isMaximized() { return this.maximized; }, unmaximize() { this.maximized = false; },
    maximize() { this.maximized = true; }, setMinimumSize(...size) { this.minimum = size; },
    setBounds(bounds) { this.bounds = bounds; },
  };
  return { window, screen, layout: new WindowLayout(window, screen, 'full') };
}

test('mode changes restore the separate user sizes and maximized state', () => {
  const { window, layout } = fixture();
  const full = { ...window.bounds }; window.maximized = true;
  layout.setMode('simple');
  assert.equal(window.bounds.width, 520); assert.equal(window.bounds.height, 380);
  assert.equal(window.maximized, false);
  window.bounds.width = 550;
  layout.setMode('full');
  assert.deepEqual(window.bounds, full); assert.equal(window.maximized, true);
  layout.setMode('simple'); assert.equal(window.bounds.width, 550);
});

test('dialogs temporarily expand simple mode and repeated notifications preserve compact bounds', () => {
  const { window, layout } = fixture(); layout.setMode('simple');
  const compact = { ...window.bounds };
  layout.setExpanded(true); layout.setExpanded(true);
  assert.equal(window.bounds.width, 740); assert.equal(window.bounds.height, 740);
  layout.setExpanded(false); assert.deepEqual(window.bounds, compact);
  layout.setExpanded(true); layout.setMode('full'); layout.setExpanded(false);
  assert.equal(window.bounds.width, 1100);
  layout.setMode('simple'); assert.deepEqual(window.bounds, compact);
});

test('initial sizes and restored positions fit small work areas and negative monitor coordinates', () => {
  const area = { x: -380, y: 30, width: 380, height: 300 };
  const { window, screen, layout } = fixture(area);
  assert.deepEqual(initialWindowOptions('simple', screen), { width: 380, height: 300, minWidth: 380, minHeight: 300 });
  layout.setMode('simple'); layout.setExpanded(true);
  assert.deepEqual(window.bounds, area); assert.deepEqual(window.minimum, [380, 300]);
  layout.setExpanded(false); assert.deepEqual(window.bounds, area);
});

test('full mode dialog notifications never change the window', () => {
  const { window, layout } = fixture(); const before = { ...window.bounds };
  layout.setExpanded(true); layout.setExpanded(false); layout.setMode('invalid');
  assert.deepEqual(window.bounds, before);
});
