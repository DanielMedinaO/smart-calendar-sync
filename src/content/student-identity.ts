/** Read only the documented student field; never log or persist its value. */
export function readStudentDocument(root: Document): string | null {
  if (root.querySelector('input[type="password"]')) return null;
  const elements = root.querySelectorAll('span#span_W0030vPERNUMDOC.ReadonlyAttribute');
  if (elements.length !== 1) return null;
  const element = elements[0];
  if (!element || element.closest('[hidden], [aria-hidden="true"]')) return null;
  for (let node: Element | null = element; node; node = node.parentElement) {
    const style = root.defaultView?.getComputedStyle(node);
    if (style?.display === 'none' || style?.visibility === 'hidden') return null;
  }
  const value = element.textContent?.trim() ?? '';
  return /^[A-Za-z0-9]{3,40}$/.test(value) ? value.toUpperCase() : null;
}
