# Smart Calendar Sync

Extensión de Chrome (Manifest V3) que sincronizará las clases de la plataforma SchoolPack de la academia SMART con Google Calendar.

> **Estado: fase 2 (v0.2.0) — lectura de clases desde SchoolPack SMART.** El popup consulta y muestra las próximas clases del estudiante autenticado. Todavía no hay OAuth, integración con Google Calendar, sincronización automática ni cancelaciones: Google Calendar sigue «Pendiente de conexión».

## Cómo funciona

```
Popup ──GET_SMART_CLASSES──▶ Background ──FETCH_SMART_CLASSES──▶ Content script (SchoolPack)
                                                                   │ fetch same-origin + DOMParser
Popup ◀──── SmartClassesResponse ◀──── Background ◀────────────────┘
```

1. El popup pide las clases al service worker (`GET_SMART_CLASSES`).
2. El service worker busca pestañas del dominio `schoolpack.smart.edu.co` con `chrome.tabs.query` (prioriza la pestaña activa y las de `/idiomas/`) y pide la consulta al content script del frame principal (`FETCH_SMART_CLASSES`). El primero que responde decide el resultado.
3. El content script ejecuta `GET /idiomas/aschedulerrequesthandler.aspx` con `credentials: 'same-origin'` (la sesión del usuario la adjunta el navegador; la extensión nunca la ve), con timeout de 15 s. El rango es del día 1 del mes actual al día 1 del mes siguiente en `America/Bogota`, calculado en cada consulta.
4. El XML se interpreta con `DOMParser` en el content script (el service worker no tiene DOM). Las fechas sin offset se leen como hora de Colombia (UTC-05:00) y se normalizan a ISO 8601 (`2026-12-07T18:00:00-05:00`).
5. El popup filtra las clases con inicio ≥ ahora, las ordena y muestra la próxima y, en una sección expandible, las demás.

Respuesta tipada (`SmartClassesResponse`): `success`, `classes`, `errorCode`, `errorMessage`, `fetchedAt` (unión discriminada por `success`).

### Errores (`errorCode`)

Una respuesta inválida **nunca** se interpreta como lista vacía.

| Código                       | Causa                                                                 |
| ---------------------------- | --------------------------------------------------------------------- |
| `NO_SMART_TAB`               | No hay pestañas de SchoolPack (el popup ofrece «Abrir SchoolPack»)     |
| `CONTENT_SCRIPT_UNAVAILABLE` | La pestaña no tiene content script (p. ej. tras actualizar la extensión): recargarla |
| `SESSION_EXPIRED`            | HTML de inicio de sesión o HTTP 401                                    |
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

- Abre el popup: el indicador de diagnóstico debe mostrar *«comunicación con el background activa (PING/PONG)»* y el pie de página, la versión `v0.2.0`.
- Entra en `https://schoolpack.smart.edu.co/idiomas/` y abre las DevTools: la consola debe mostrar `[Smart Calendar Sync] Content script loaded on SchoolPack.`

### Validar con una sesión real de SMART

1. Recarga la extensión en `chrome://extensions` y **recarga (F5) las pestañas de SchoolPack ya abiertas** (el content script antiguo queda huérfano tras actualizar).
2. Sin ninguna pestaña de SchoolPack: el popup debe mostrar «Sin pestaña abierta» y el botón **Abrir SchoolPack**.
3. Inicia sesión en SchoolPack, abre el popup: SchoolPack debe pasar a «Conectado», con la próxima clase, el desplegable «Más clases (n)» y «Última consulta exitosa».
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
src/content/           Content script (IIFE autocontenido)
src/popup/             Lógica y estilos del popup
src/services/          Mensajería, SmartService (smart.service.ts) y selección de pestañas
src/models/            Mensajes tipados, SmartClass y códigos de error
src/utils/             Parser XML, fechas/zona horaria, formato, filtrado/orden, logger
tests/                 Pruebas unitarias (fixtures sintéticos en tests/fixtures/)
```

## Build

`npm run build` ejecuta dos compilaciones de Vite con la misma configuración (`vite.config.ts`):

1. Popup (`dist/index.html` + `dist/assets/*`) y service worker (`dist/background.js`, módulo ES).
2. Content script (`dist/content.js`) como IIFE autocontenido, sin `import`/`export`.

## Seguridad y permisos

- Permisos: `storage` (sin uso todavía) y `host_permissions` únicamente para `https://schoolpack.smart.edu.co/*` (necesario para localizar pestañas con `chrome.tabs.query`). No se piden `cookies`, `tabs` ni acceso a todos los sitios.
- El content script solo se inyecta en `https://schoolpack.smart.edu.co/idiomas/*`, solo en el frame principal, y solo responde a mensajes de este background.
- Los mensajes no admiten URLs: el endpoint es una constante.
- No se leen cookies ni tokens, no se almacenan contraseñas ni clases (solo en memoria del popup), no se imprimen respuestas XML, no se envían datos a servicios externos, no se cargan scripts remotos y no hay consultas periódicas.
- Los datos del servidor se muestran con `textContent`; nunca con `innerHTML`.
