/**
 * 通行密钥选择窗口。
 *
 * 只接收后台给出的随机 id 与展示字段；这里没有 cipherId、credentialId，
 * 更没有私钥或明文密码。决定只回传「选了哪个 id」，签名仍在后台完成（S-4）。
 */
import type { PasskeyCandidateView } from '../core/passkey-selection.js';
import { MSG, type PasskeyPendingResponse } from '../shared/messages.js';
import { initAppearance } from './theme.js';

function byId(id: string): HTMLElement {
  const element = document.getElementById(id);
  if (element === null) throw new Error(`missing element: ${id}`);
  return element;
}

const requestId = new URLSearchParams(window.location.search).get('id') ?? '';
const candidatesEl = byId('candidates');
const hostEl = byId('site-host');

function stateBox(message: string): HTMLElement {
  const box = document.createElement('div');
  box.className = 'state-box';
  const text = document.createElement('span');
  text.textContent = message;
  box.append(text);
  return box;
}

function decide(candidateId: string | null): void {
  void chrome.runtime
    .sendMessage({ type: MSG.PASSKEY_SELECT, requestId, candidateId })
    .catch(() => {
      // 后台不可用时页面侧已有 120 秒超时兜底，这里只管关窗
    });
  window.close();
}

function renderCandidate(candidate: PasskeyCandidateView): HTMLElement {
  const row = document.createElement('button');
  row.type = 'button';
  row.className = 'candidate-card';

  const mark = document.createElement('span');
  mark.className = 'site-mark';
  mark.textContent = (candidate.name.trim().charAt(0) || '?').toUpperCase();
  mark.setAttribute('aria-hidden', 'true');

  const meta = document.createElement('span');
  meta.className = 'candidate-meta';
  const title = document.createElement('strong');
  title.textContent = candidate.name;
  const subtitle = document.createElement('small');
  subtitle.textContent = candidate.username.length > 0 ? candidate.username : candidate.rpId;
  meta.append(title, subtitle);

  const chevron = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  chevron.setAttribute('class', 'candidate-chevron');
  chevron.setAttribute('viewBox', '0 0 24 24');
  chevron.setAttribute('fill', 'none');
  chevron.setAttribute('stroke', 'currentColor');
  chevron.setAttribute('stroke-width', '2');
  chevron.setAttribute('stroke-linecap', 'round');
  chevron.setAttribute('stroke-linejoin', 'round');
  chevron.setAttribute('aria-hidden', 'true');
  const chevronPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  chevronPath.setAttribute('d', 'M9 18l6-6-6-6');
  chevron.append(chevronPath);

  row.append(mark, meta, chevron);

  const choose = (): void => {
    decide(candidate.id);
  };
  row.addEventListener('click', choose);
  return row;
}

async function init(): Promise<void> {
  const pending = (await chrome.runtime.sendMessage({
    type: MSG.PASSKEY_PENDING,
    requestId,
  })) as unknown as PasskeyPendingResponse | null;

  if (pending === null || pending.candidates.length === 0) {
    candidatesEl.replaceChildren(stateBox('选择请求已过期，请重新登录。'));
    return;
  }

  try {
    hostEl.textContent = new URL(pending.origin).hostname;
  } catch {
    hostEl.textContent = pending.origin;
  }

  const rows = pending.candidates.map(renderCandidate);
  const cancel = document.createElement('div');
  cancel.className = 'cred-actions';
  const cancelButton = document.createElement('button');
  cancelButton.type = 'button';
  cancelButton.className = 'act';
  cancelButton.textContent = '取消';
  cancelButton.addEventListener('click', () => {
    decide(null);
  });
  cancel.append(cancelButton);
  candidatesEl.replaceChildren(...rows, cancel);
}

void initAppearance();
void init();
