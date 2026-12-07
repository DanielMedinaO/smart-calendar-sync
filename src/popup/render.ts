import type { SmartClass } from '../models/smart-class.model';
import { formatDate, formatDuration, formatTime, formatWeekday } from '../utils/format';
import { COLOMBIA_TIME_ZONE } from '../utils/date';

/** All DOM is built with createElement/textContent: server data never reaches innerHTML. */
function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function detailRows(smartClass: SmartClass): [string, string][] {
  const rows: [string, string][] = [];
  if (smartClass.campus) rows.push(['Sede', smartClass.campus]);
  if (smartClass.group && !/^por asignar$/i.test(smartClass.group.trim())) rows.push(['Grupo', smartClass.group]);
  if (smartClass.classroom) rows.push(['Salón', smartClass.classroom]);
  return rows;
}

export function renderClass(smartClass: SmartClass): HTMLElement {
  const root = el('article', 'class');
  const date = new Date(smartClass.startTime);
  const badge = el('div', 'class__badge');
  badge.append(
    el('span', 'class__month', new Intl.DateTimeFormat('es-CO', { timeZone: COLOMBIA_TIME_ZONE, month: 'short' }).format(date)),
    el('strong', 'class__day', new Intl.DateTimeFormat('es-CO', { timeZone: COLOMBIA_TIME_ZONE, day: '2-digit' }).format(date)),
    el('span', 'class__weekday', formatWeekday(date)),
  );
  const content = el('div', 'class__content');
  root.append(badge, content);

  const title = [
    smartClass.classNumber ? `Clase ${smartClass.classNumber}` : null,
    smartClass.level ?? (smartClass.name || null),
  ]
    .filter((part): part is string => part !== null)
    .join(' · ');
  content.append(el('p', 'class__title', title || 'Clase'));

  content.append(
    el('p', 'class__date', `${formatWeekday(smartClass.startTime)}, ${formatDate(smartClass.startTime)}`),
  );
  content.append(
    el(
      'p',
      'class__time',
      `${formatTime(smartClass.startTime)} – ${formatTime(smartClass.endTime)} · ${formatDuration(smartClass.durationMinutes)}`,
    ),
  );

  const rows = detailRows(smartClass);
  if (rows.length > 0) {
    const list = el('dl', 'class__details');
    for (const [label, value] of rows) {
      list.append(el('dt', 'class__label', label), el('dd', 'class__value', value));
    }
    content.append(list);
  }
  return root;
}

export function renderMessage(container: HTMLElement, text: string): void {
  container.replaceChildren(el('p', 'card__empty', text));
}

export function renderNextClass(container: HTMLElement, smartClass: SmartClass): void {
  container.replaceChildren(renderClass(smartClass));
}

export function renderClassList(container: HTMLElement, classes: readonly SmartClass[]): void {
  container.replaceChildren(
    ...classes.map((smartClass) => {
      const item = el('li', 'class-list__item');
      item.append(renderClass(smartClass));
      return item;
    }),
  );
}
