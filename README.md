# Smart Calendar Sync

Extensión de Chrome (Manifest V3) que sincronizará las clases de la plataforma SchoolPack de la academia SMART con Google Calendar.

> **Estado: fase 2.1 (v0.2.1) — lectura de clases desde SchoolPack SMART con inicialización automática del calendario.** El popup consulta y muestra las próximas clases del estudiante autenticado. Todavía no hay OAuth, integración con Google Calendar, sincronización automática ni cancelaciones: Google Calendar sigue «Pendiente de conexión».

## Cómo funciona

```
Popup ──GET_SMART_CLASSES──▶ Background ──FETCH_SMART_CLASSES──▶ Content script (SchoolPack)
                                                                   │ SchoolPackInitializer (botón Horario)
                                                                   │ SmartService: fetch same-origin + XmlParser
Popup ◀──── SmartClassesResponse ◀──── Background ◀────────────────┘
Popup ◀──── SMART_STATUS (progreso: INITIALIZING_SCHEDULE / SCHEDULE_READY) ── Content script
```

1. El popup pide las clases al service worker (`GET_SMART_CLASSES`).
2. El service worker busca pestañas del dominio `schoolpack.smart.edu.co` con `chrome.tabs.query` (prioriza la pestaña activa y las de `/idiomas/`) y pide la consulta al content script del frame principal (`FETCH_SMART_CLASSES`). El primero que responde decide el resultado.
3. El content script, **antes de consultar**, prepara el calendario (ver «Inicialización del calendario»). Después ejecuta `GET /idiomas/aschedulerrequesthandler.aspx` con `credentials: 'same-origin'` (la sesión del usuario la adjunta el navegador; la extensión nunca la ve), con timeout de 15 s. El rango es del día 1 del mes actual al día 1 del mes siguiente en `America/Bogota`, calculado en cada consulta.
4. El XML se interpreta con `DOMParser` en el content script (el service worker no tiene DOM). Las fechas sin offset se leen como hora de Colombia (UTC-05:00) y se normalizan a ISO 8601 (`2026-12-07T18:00:00-05:00`).
5. El popup filtra las clases con inicio ≥ ahora, las ordena y muestra la próxima y, en una sección expandible, las demás.

### Inicialización del calendario

La consulta XML solo devuelve clases después de abrir el calendario con el botón **Horario**; antes puede devolver un XML vacío. Con cada actualización solicitada por el usuario, `SchoolPackInitializer` (`src/services/schoolpack-initializer.service.ts`):

1. Comprueba que la página es `https://schoolpack.smart.edu.co/idiomas/*` (`SMART_PAGE_REQUIRED`).
2. Si el calendario ya está abierto **y listo**, no hace clic.
3. Si no, localiza `input#BUTTON2[value="Horario"]` y comprueba que está habilitado (`SCHEDULE_BUTTON_NOT_FOUND`; si la página muestra un campo de contraseña, `AUTHENTICATION_REQUIRED`).
4. Hace `click()` y espera con `MutationObserver` (documento principal e iframes del mismo origen), el evento `load` del iframe y un `PerformanceObserver`, sin `setTimeout` fijo. Máximo 15 s (`SCHEDULE_INITIALIZATION_TIMEOUT`). Todos los observadores, listeners y timers se liberan al terminar, expirar o cancelar (`pagehide`).
5. Ejecuta la consulta existente (`SmartService` + `XmlParser`).
6. Si el calendario lo abrió la extensión, intenta cerrarlo con su propio control de cierre; si lo abrió el usuario, lo deja abierto.

**Señal de «calendario listo»** (que el modal o el iframe aparezcan no basta): el contenedor de DHTMLX Scheduler (`.dhx_cal_container`) existe, su documento está en `readyState === 'complete'` y el propio scheduler terminó su petición a `aschedulerrequesthandler` (se lee del Resource Timing de la página; la extensión no repite ni reproduce peticiones de GeneXus). En un clic nuevo solo cuentan peticiones posteriores al clic.

- **Single-flight:** solicitudes concurrentes comparten una única inicialización/consulta (un solo clic).
- **Sin estado entre ejecuciones:** cada ejecución inspecciona el DOM vivo, así que recargas, navegación o cambio de sesión no dejan una inicialización «vigente» obsoleta.
- Un fallo de inicialización se devuelve como error y **no** se consulta SMART: el popup solo muestra «No hay clases próximas» si inicialización y consulta terminaron bien.
- Mientras inicializa, el popup muestra «Inicializando calendario de SMART...» y mantiene deshabilitado «Actualizar clases».

#### Pendiente de confirmar con el DOM real

- **Cierre del calendario:** `SCHEDULE_CLOSE_SELECTOR` está en `null` a propósito (no se ha inspeccionado el modal ni su botón de cierre). Mientras no se configure, el calendario abierto por la extensión **se queda abierto**. Para configurarlo hace falta el `outerHTML` del botón de cierre del modal.
- `.dhx_cal_container` (contenedor del scheduler) y la señal de Resource Timing de `aschedulerrequesthandler` son suposiciones razonables sobre DHTMLX, aún no verificadas en la página real. Si el calendario nunca se considera listo, aparecerá `SCHEDULE_INITIALIZATION_TIMEOUT`.
- Que el `click()` programático dispare el manejador de GeneXus (`data-gx-evt="5"`) igual que un clic manual.
- `iframe[src*="wv0769"]` es solo una pista; la detección se basa en el contenedor real.

Respuesta tipada (`SmartClassesResponse`): `success`, `classes`, `errorCode`, `errorMessage`, `fetchedAt` (unión discriminada por `success`).

### Errores (`errorCode`)

Una respuesta inválida **nunca** se interpreta como lista vacía.

| Código                       | Causa                                                                 |
| ---------------------------- | --------------------------------------------------------------------- |
| `NO_SMART_TAB`               | No hay pestañas de SchoolPack (el popup ofrece «Abrir SchoolPack»)     |
| `CONTENT_SCRIPT_UNAVAILABLE` | La pestaña no tiene content script (p. ej. tras actualizar la extensión): recargarla |
| `SESSION_EXPIRED`            | HTML de inicio de sesión o HTTP 401                                    |
| `AUTHENTICATION_REQUIRED`    | La página de SchoolPack pide iniciar sesión (sin botón Horario)        |
| `SMART_PAGE_REQUIRED`        | Pestaña de SchoolPack fuera de `/idiomas/` o sin la página principal   |
| `SCHEDULE_BUTTON_NOT_FOUND`  | No existe el botón Horario o está deshabilitado                        |
| `SCHEDULE_INITIALIZATION_TIMEOUT` | El calendario no quedó listo en 15 s                              |
| `SECURITY_CHALLENGE`         | Verificación de Cloudflare / respuesta de seguridad                    |
| `UNEXPECTED_REDIRECT`        | La consulta fue redirigida a otra URL                                  |
| `HTTP_ERROR`                 | Código HTTP no exitoso                                                 |
| `NETWORK_ERROR` / `TIMEOUT`  | Fallo de conexión / más de 15 s                                        |
| `INVALID_XML`                | Cuerpo vacío o XML mal formado                                         |
| `UNEXPECTED_STRUCTURE`       | XML o HTML que no corresponde al scheduler                             |
| `INVALID_DATA`               | Todos los eventos tienen fechas o duración inválidas                   |

Los eventos individuales inválidos (fecha imposible, fin ≤ inicio o duración > 12 h) se omiten y el popup lo avisa. El `Id` del servidor no se asume persistente. Los eventos fuera del rango solicitado se descartan (el día `to` se considera incluido).

## Requisitos

- Node.js 20 o superior
- Google Chrome

## Instalación local

```bash
npm install
npm run build
```

1. Abre `chrome://extensions`.
2. Activa **Modo de desarrollador**.
3. Pulsa **Cargar descomprimida** y selecciona la carpeta `dist/`.
4. Tras cada `npm run build`, pulsa el botón de recargar de la extensión.

### Comprobar que funciona

- Abre el popup: el indicador de diagnóstico debe mostrar *«comunicación con el background activa (PING/PONG)»* y el pie de página, la versión `v0.2.1`.
- Entra en `https://schoolpack.smart.edu.co/idiomas/` y abre las DevTools: la consola debe mostrar `[Smart Calendar Sync] Content script loaded on SchoolPack.`

### Validar con una sesión real de SMART

1. Recarga la extensión en `chrome://extensions` y **recarga (F5) las pestañas de SchoolPack ya abiertas** (el content script antiguo queda huérfano tras actualizar).
2. Sin ninguna pestaña de SchoolPack: el popup debe mostrar «Sin pestaña abierta» y el botón **Abrir SchoolPack**.
3. Inicia sesión en SchoolPack, sin pulsar Horario, y abre el popup: debe mostrar «Inicializando calendario de SMART...», la extensión abre el calendario sola y SchoolPack pasa a «Conectado», con la próxima clase, el desplegable «Más clases (n)» y «Última consulta exitosa».
   - Con el calendario abierto manualmente antes, no debe hacer un segundo clic y debe dejarlo abierto.
   - Si falla, anota el código de error mostrado y la consola de la pestaña (`[Smart Calendar Sync]`).
4. Pulsa **Actualizar clases** (se deshabilita mientras consulta).
5. Cierra la sesión en SchoolPack y pulsa **Actualizar clases**: debe pedir iniciar sesión de nuevo («Sesión expirada»), no mostrar «sin clases».
6. En DevTools de la pestaña → Network, comprueba una sola petición a `aschedulerrequesthandler.aspx` con `from`/`to` del mes actual.

## Scripts

| Comando             | Descripción                                                       |
| ------------------- | ----------------------------------------------------------------- |
| `npm run build`     | Comprueba tipos y genera la extensión en `dist/`                  |
| `npm run typecheck` | Comprobación de TypeScript (`strict`)                             |
| `npm run test`      | Pruebas unitarias con Vitest (jsdom para las que usan `DOMParser`) |

## Estructura

```
public/manifest.json   Manifest V3 (se copia a dist/)
public/icons/          Iconos de la extensión (PNG para Chrome, SVG local)
index.html             Popup
src/background/        Service worker (módulo ES)
src/content/           Content script (IIFE autocontenido) y fetch-handler (inicializador → consulta)
src/popup/             Lógica y estilos del popup
src/services/          Mensajería, SmartService (smart.service.ts), SchoolPackInitializer y selección de pestañas
src/models/            Mensajes tipados, SmartClass y códigos de error
src/utils/             Parser XML, utilidades DOM (esperas con observadores), fechas/zona horaria, formato, filtrado/orden, logger
tests/                 Pruebas unitarias (fixtures sintéticos en tests/fixtures/)
```

## Build

`npm run build` ejecuta dos compilaciones de Vite con la misma configuración (`vite.config.ts`):

1. Popup (`dist/index.html` + `dist/assets/*`) y service worker (`dist/background.js`, módulo ES).
2. Content script (`dist/content.js`) como IIFE autocontenido, sin `import`/`export`.

## Seguridad y permisos

- Los permisos no cambian en 0.2.1. Permisos: `storage` (sin uso todavía) y `host_permissions` únicamente para `https://schoolpack.smart.edu.co/*` (necesario para localizar pestañas con `chrome.tabs.query`). No se piden `cookies`, `tabs` ni acceso a todos los sitios.
- El content script solo se inyecta en `https://schoolpack.smart.edu.co/idiomas/*`, solo en el frame principal, y solo responde a mensajes de este background.
- Los mensajes no admiten URLs: el endpoint es una constante. El único clic que realiza la extensión es sobre el botón Horario (y, cuando se configure, sobre el cierre de ese mismo calendario); no reserva, cancela ni modifica clases.
- No se leen cookies ni tokens, no se almacenan contraseñas ni clases (solo en memoria del popup), no se imprimen respuestas XML, no se envían datos a servicios externos, no se cargan scripts remotos y no hay consultas periódicas.
- Los datos del servidor se muestran con `textContent`; nunca con `innerHTML`.
