// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { readStudentDocument } from '../src/content/student-identity';

describe('SchoolPack student field', () => {
  it('reads only the documented authenticated field', () => {
    document.body.innerHTML = '<span class="ReadonlyAttribute" id="span_W0030vPERNUMDOC">FAKE12345</span>';
    expect(readStudentDocument(document)).toBe('FAKE12345');
    document.body.insertAdjacentHTML('beforeend', '<input type="password">');
    expect(readStudentDocument(document)).toBeNull();
  });

  it('rejects missing, hidden, duplicated, and malformed values', () => {
    document.body.innerHTML = '';
    expect(readStudentDocument(document)).toBeNull();
    document.body.innerHTML = '<div hidden><span class="ReadonlyAttribute" id="span_W0030vPERNUMDOC">FAKE12345</span></div>';
    expect(readStudentDocument(document)).toBeNull();
    document.body.innerHTML = '<span class="ReadonlyAttribute" id="span_W0030vPERNUMDOC">?</span>';
    expect(readStudentDocument(document)).toBeNull();
    document.body.innerHTML = '<span class="ReadonlyAttribute" id="span_W0030vPERNUMDOC">FAKE12345</span><span class="ReadonlyAttribute" id="span_W0030vPERNUMDOC">FAKE67890</span>';
    expect(readStudentDocument(document)).toBeNull();
  });
});
