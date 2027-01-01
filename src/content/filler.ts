/**
 * 填充引擎（S-4）：只写 input.value 并派发 input/change 事件。
 * 绝不把凭证写入页面可读的属性、全局变量或 DOM 节点特性。
 */
import type { FillPlan } from '../core/fill.js';
import type { DetectedField } from './detector.js';

export type { FillPlan };

/**
 * 用输入框原型上的原生 setter 写值，绕过 React 等框架在元素实例上覆盖的 value setter +
 * 内部 value tracker。直接 `input.value = x` 会让框架认为“值没变”，随后重渲染把值清掉，
 * 表现为某些站点“有时填充不进去”。
 */
function setNativeValue(input: HTMLInputElement, value: string): void {
  const prototype = Object.getPrototypeOf(input) as object | null;
  // 在原型上执行 value setter（receiver 仍是 input），避开 React 加在元素实例上的覆盖
  if (prototype !== null && Reflect.set(prototype, 'value', value, input)) return;
  input.value = value;
}

export function fillFields(fields: readonly DetectedField[], plan: FillPlan): number {
  let filled = 0;
  for (const field of fields) {
    const value = plan[field.kind];
    if (value === undefined || value.length === 0) continue;
    setNativeValue(field.element, value);
    // composed: true 让事件能穿出 Shadow DOM，框架挂在根容器上的委托监听才能收到
    field.element.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    field.element.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    filled += 1;
  }
  return filled;
}
