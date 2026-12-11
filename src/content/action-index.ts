import { createActionIntentListener } from './action-intent';
import { logger } from '../utils/logger';
import { isSchoolPackActionContext, MESSAGE_SCHOOLPACK_FRAME_CONTEXT } from '../models/messages';
import { readStudentDocument } from './student-identity';
import type { SchoolPackActionContext, SchoolPackActionIntentMessage } from '../models/messages';

function parentSchoolPackDocument(): Document | null {
  try {
    const parent = window.top;
    return parent?.location.origin === 'https://schoolpack.smart.edu.co' &&
      parent.location.pathname === '/idiomas/wv0527.aspx' ? parent.document : null;
  } catch {
    return null;
  }
}

if (window.top !== window && (
  window.location.pathname === '/idiomas/wv0613.aspx' ||
  window.location.pathname === '/idiomas/wv0614a.aspx'
)) {
  const parentDocument = parentSchoolPackDocument();
  const initialStudent = parentDocument ? readStudentDocument(parentDocument) : null;
  let cachedContext: SchoolPackActionContext | null = null;
  const getContext = (student: string | null) =>
    chrome.runtime.sendMessage({ type: MESSAGE_SCHOOLPACK_FRAME_CONTEXT }).then((value: unknown) =>
      cachedContext = isSchoolPackActionContext(value) && parentDocument && student &&
        parentSchoolPackDocument() === parentDocument && readStudentDocument(parentDocument) === student ? value : null,
    () => {
      logger.warn('SCHOOLPACK_ACTION_INTENT codigo=CONTEXT_UNAVAILABLE');
      return null;
    });
  const context = getContext(initialStudent);
  document.addEventListener('click', createActionIntentListener((message) => {
    if (!parentDocument || parentSchoolPackDocument() !== parentDocument) {
      logger.warn('SCHOOLPACK_ACTION_INTENT codigo=CONTEXT_UNAVAILABLE');
      return;
    }
    const student = readStudentDocument(parentDocument);
    if (!student) {
      logger.warn('SCHOOLPACK_ACTION_INTENT codigo=STUDENT_IDENTITY_UNAVAILABLE');
      return;
    }
    const send = (intent: SchoolPackActionIntentMessage, value: SchoolPackActionContext) =>
      chrome.runtime.sendMessage({ ...intent, ...value }).then((result: unknown) => {
        if (typeof result !== 'object' || result === null || !('ok' in result) || result.ok !== true) {
          logger.warn('SCHOOLPACK_ACTION_INTENT codigo=DELIVERY_FAILED');
        }
      });
    const result = cachedContext && student === initialStudent ? send(message, cachedContext) : context.then((value) =>
      value && student === initialStudent ? value : getContext(student),
    ).then((value) => {
      if (!value || parentSchoolPackDocument() !== parentDocument || readStudentDocument(parentDocument) !== student) {
        logger.warn('SCHOOLPACK_ACTION_INTENT codigo=CONTEXT_CHANGED');
        return;
      }
      return send(message, value);
    });
    void result.catch(() => {
      logger.warn('SCHOOLPACK_ACTION_INTENT codigo=BACKGROUND_UNAVAILABLE');
    });
  }), true);
}
