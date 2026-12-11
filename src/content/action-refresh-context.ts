import type { SmartClassesResponse } from '../models/messages';
import { SCHEDULE_BUTTON_SELECTOR } from '../services/schoolpack-initializer.service';
import { isElementEnabled } from '../utils/dom.utils';
import { readStudentDocument } from './student-identity';

export function hasBlockingFrame(root: Document): boolean {
  for (const frame of root.querySelectorAll('iframe')) {
    let path: string;
    try {
      if (!frame.getAttribute('src') && !frame.hasAttribute('srcdoc')) continue;
      if (frame.hasAttribute('srcdoc')) {
        path = '';
      } else {
        const url = new URL(frame.src, root.location.href);
        if (url.protocol === 'about:') continue;
        path = url.origin === 'https://schoolpack.smart.edu.co' ? url.pathname.toLowerCase() : '';
      }
    } catch {
      return true;
    }

    if (path === '/idiomas/wv0769.aspx') continue;
    let visible = true;
    for (let node: Element | null = frame; node; node = node.parentElement) {
      const style = root.defaultView?.getComputedStyle(node);
      if (node.hasAttribute('hidden') || node.getAttribute('aria-hidden') === 'true' ||
          style?.display === 'none' || style?.visibility === 'hidden') {
        visible = false;
        break;
      }
    }
    if (visible) return true;
  }
  return false;
}

export function isActionContextReady(root: Document): boolean {
  const button = root.querySelector(SCHEDULE_BUTTON_SELECTOR);
  return Boolean(readStudentDocument(root) && button && isElementEnabled(button) &&
    !root.querySelector('input[type="password"]') && !hasBlockingFrame(root));
}

export async function refreshFromAction(
  root: Document,
  expectedFingerprint: string,
  documentToken: string,
  currentToken: () => string,
  fingerprint: (document: string) => Promise<string>,
  fetchClasses: () => Promise<SmartClassesResponse>,
): Promise<{ response: SmartClassesResponse; fingerprint: string; documentToken: string } | null> {
  const before = readStudentDocument(root);
  if (!before || !isActionContextReady(root) || await fingerprint(before) !== expectedFingerprint ||
      currentToken() !== documentToken || !isActionContextReady(root)) return null;
  const response = await fetchClasses();
  const after = readStudentDocument(root);
  if (currentToken() !== documentToken || !after || after !== before ||
      await fingerprint(after) !== expectedFingerprint || currentToken() !== documentToken) return null;
  return { response, documentToken, fingerprint: expectedFingerprint };
}
