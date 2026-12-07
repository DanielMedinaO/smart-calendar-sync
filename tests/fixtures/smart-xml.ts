/** Synthetic fixtures: no real student data. */

export interface EventFixture {
  id?: string;
  name?: string;
  notes?: string;
  link?: string;
  start?: string;
  end?: string;
}

export function eventXml(event: EventFixture = {}): string {
  const {
    id = '1',
    name = 'TESTA1',
    notes = 'Nivel: TESTA1 - Grupo: G-01 - Clase: 5 - Sede: SEDE UNO - Sala: Aula 2 - Link Virtual: https://meet.example.com/abc',
    link = '',
    start = '2026-12-07T18:00:00',
    end = '2026-12-07T19:30:00',
  } = event;
  return `<event>
    <Id>${id}</Id>
    <Name>${name}</Name>
    <Notes>${notes}</Notes>
    ${link ? `<Link>${link}</Link>` : '<Link />'}
    <StartTime>${start}</StartTime>
    <EndTime>${end}</EndTime>
    <AdditionalInformation />
  </event>`;
}

export const wrap = (...events: string[]): string =>
  `<?xml version="1.0" encoding="utf-8"?><data>${events.join('')}</data>`;

export const SINGLE_CLASS_XML = wrap(eventXml());

export const MULTIPLE_CLASSES_XML = wrap(
  eventXml({ id: '3', start: '2026-12-21T18:00:00', end: '2026-12-21T19:30:00' }),
  eventXml({ id: '1', start: '2026-12-07T18:00:00', end: '2026-12-07T19:30:00' }),
  eventXml({ id: '2', start: '2026-12-14T18:00:00', end: '2026-12-14T19:30:00' }),
);

export const EMPTY_XML = '<?xml version="1.0" encoding="utf-8"?><data />';

export const MALFORMED_XML = '<data><event><Id>1</Id><Name>TESTA1</event></data>';

export const LOGIN_HTML = `<!DOCTYPE html><html><head><title>Iniciar sesión</title></head>
<body><form><input type="text" name="user" /><input type="password" name="pass" /></form></body></html>`;

export const CHALLENGE_HTML =
  '<!DOCTYPE html><html><head><title>Just a moment...</title></head><body>cf-chl</body></html>';

export const UNKNOWN_ROOT_XML = '<?xml version="1.0"?><error><code>7</code></error>';
