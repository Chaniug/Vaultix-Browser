/**
 * 页内浮层样式。
 * 挂在封闭 Shadow DOM 内：页面样式不会渗入，浮层样式也不会污染页面。
 * 不加载任何外部字体或样式（M-4）；默认浅色，与 popup 的浅色视觉系统一致，
 * 用户在扩展设置里选「暗色 / 跟随系统」时通过 .vx-root[data-theme='dark'] 切换。
 */
export const OVERLAY_CSS = `:host {
  all: initial !important;
  position: fixed !important;
  top: 0 !important;
  left: 0 !important;
  width: 0 !important;
  height: 0 !important;
  margin: 0 !important;
  padding: 0 !important;
  border: 0 !important;
  z-index: 2147483647 !important;
}
.vx-root {
  --vx-surface: #ffffff;
  --vx-surface-2: #f7f9fd;
  --vx-surface-3: #eef1f8;
  --vx-border: #e4e9f2;
  --vx-border-strong: #cbd4e4;
  --vx-text: #1a2235;
  --vx-muted: #5d6980;
  --vx-faint: #8b96aa;
  --vx-accent: #4f46e5;
  --vx-accent-hover: #4338ca;
  --vx-accent-soft: #eef2ff;
  --vx-accent-ink: #ffffff;
  --vx-success: #0f9d76;
  --vx-success-hover: #0c8563;
  --vx-success-soft: #e7f7f1;
  --vx-bw: #4b78c4;
  --vx-bw-soft: #eef3fb;
  --vx-shadow: 0 10px 30px rgb(16 24 40 / 14%), 0 2px 6px rgb(16 24 40 / 6%);
  color-scheme: light;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
  font-size: 13px;
  line-height: 1.5;
  color: var(--vx-text);
}
.vx-root[data-theme='dark'] {
  --vx-surface: #161d2e;
  --vx-surface-2: #1c2538;
  --vx-surface-3: #232e45;
  --vx-border: #2b3852;
  --vx-border-strong: #3d4d6b;
  --vx-text: #eef2fb;
  --vx-muted: #9aa8c2;
  --vx-faint: #6b7a96;
  --vx-accent: #7c8cff;
  --vx-accent-hover: #93a0ff;
  --vx-accent-soft: #1e2749;
  --vx-accent-ink: #0a1024;
  --vx-success: #34d399;
  --vx-success-hover: #5ee3be;
  --vx-success-soft: #102e28;
  --vx-bw: #8aa4ff;
  --vx-bw-soft: #1e2749;
  --vx-shadow: 0 12px 34px rgb(0 0 0 / 40%);
  color-scheme: dark;
}
.vx-icon {
  position: fixed;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: var(--vx-success);
  color: #ffffff;
  box-shadow: 0 1px 4px rgb(16 24 40 / 18%);
  cursor: pointer;
}
.vx-icon.muted {
  background: var(--vx-surface-3);
  color: var(--vx-muted);
}
.vx-icon.totp {
  background: var(--vx-bw);
  color: #ffffff;
}
.vx-icon:hover {
  background: var(--vx-success-hover);
}
.vx-icon.muted:hover {
  background: var(--vx-border-strong);
  color: var(--vx-text);
}
.vx-icon.totp:hover {
  filter: brightness(1.08);
}
.vx-icon svg {
  width: 12px;
  height: 12px;
}
.vx-panel {
  position: fixed;
  box-sizing: border-box;
  overflow-y: auto;
  padding: 8px;
  border: 1px solid var(--vx-border-strong);
  border-radius: 12px;
  background: var(--vx-surface);
  box-shadow: var(--vx-shadow);
}
.vx-panel-head {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  padding: 2px 6px 6px;
  font-size: 12px;
  color: var(--vx-faint);
}
.vx-row {
  border-radius: 9px;
  padding: 9px;
  margin-bottom: 6px;
  background: var(--vx-surface-2);
  cursor: pointer;
}
.vx-row:hover,
.vx-row.active {
  background: var(--vx-accent-soft);
  outline: 1px solid var(--vx-accent);
}
.vx-row-main {
  display: flex;
  align-items: center;
  gap: 6px;
}
.vx-badge {
  flex: none;
  padding: 1px 5px;
  border-radius: 4px;
  font-size: 11px;
  font-weight: 600;
}
.vx-badge.kp {
  background: var(--vx-success-soft);
  color: var(--vx-success);
}
.vx-badge.bw {
  background: var(--vx-bw-soft);
  color: var(--vx-bw);
}
.vx-row-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  font-weight: 600;
  color: var(--vx-text);
}
.vx-row-actions {
  flex: none;
  display: flex;
  gap: 4px;
  margin-left: auto;
}
.vx-btn {
  font: inherit;
  font-size: 12px;
  min-height: 28px;
  padding: 4px 10px;
  border: 1px solid var(--vx-border-strong);
  border-radius: 7px;
  background: var(--vx-surface);
  color: var(--vx-muted);
  cursor: pointer;
  white-space: nowrap;
}
.vx-btn.compact {
  padding: 4px 7px;
}
.vx-btn.primary {
  border-color: var(--vx-accent);
  background: var(--vx-accent);
  color: var(--vx-accent-ink);
}
.vx-btn:hover {
  border-color: var(--vx-accent);
  color: var(--vx-accent);
}
.vx-btn.primary:hover {
  border-color: var(--vx-accent-hover);
  background: var(--vx-accent-hover);
  color: var(--vx-accent-ink);
}
.vx-row-user {
  margin-top: 3px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  color: var(--vx-muted);
}
.vx-empty {
  padding: 14px 10px;
  text-align: center;
  font-size: 12px;
  color: var(--vx-muted);
}
.vx-foot {
  margin-top: 6px;
  padding: 8px 6px 2px;
  border-top: 1px solid var(--vx-border);
}
.vx-foot-btn {
  width: 100%;
  min-height: 28px;
  padding: 0;
  border: 0;
  background: none;
  color: var(--vx-muted);
  font: inherit;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}
.vx-foot-btn:hover {
  color: var(--vx-accent);
}
.vx-bar {
  position: fixed;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  border: 1px solid var(--vx-border-strong);
  border-radius: 12px;
  background: var(--vx-surface);
  box-shadow: var(--vx-shadow);
}
.vx-bar.vx-toast {
  color: var(--vx-muted);
  font-size: 12px;
  justify-content: center;
}
.vx-bar-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.vx-bar-actions {
  flex: none;
  display: flex;
  gap: 6px;
}
.vx-src {
  flex: none;
  display: flex;
  gap: 2px;
  padding: 2px;
  border-radius: 8px;
  background: var(--vx-surface-3);
}
.vx-src button {
  padding: 3px 8px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--vx-muted);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.vx-src button.active {
  background: var(--vx-accent-soft);
  color: var(--vx-accent);
  font-weight: 600;
}
.vx-hidden {
  display: none;
}
`;
