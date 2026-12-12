# Smart Calendar Sync

Extensión de Chrome (Manifest V3) que sincroniza las clases de SchoolPack de la academia SMART con Google Calendar.

> **Estado: v1.0.0, preparada para validación antes de publicar.** La validación manual en Chrome, SchoolPack y Google Calendar sigue pendiente y es necesaria antes del cierre/publicación definitiva. Sincroniza automáticamente cuando Google y el destino están autorizados; no realiza consultas periódicas.

## Cómo funciona

```
Automático (al cargar la página):
Content script ─SMART_FETCH_STARTED──▶ Background  (concede o niega el «lease» en storage)
Content script ─SMART_FETCH_COMPLETED / SMART_FETCH_FAILED──▶ Background ──▶ chrome.storage.local
Popup ──GET_CACHED_SMART_CLASSES──▶ Background (lee storage, sin consultar) · chrome.storage.onChanged

Manual (botón «Sincronizar ahora»):
Popup ──SYNC_GOOGLE_CALENDAR──▶ Cola del background ──FETCH_SMART_CLASSES──▶ Content script (SchoolPack)
                                                                   │ SchoolPackInitializer (botón Horario)
                                                                   │ SmartService: fetch same-origin + XmlParser
Popup ◀──── resultado de sincronización ◀──── Background ◀────────┘
```

1. El popup solicita una sincronización al service worker (`SYNC_GOOGLE_CALENDAR`); el trabajo consulta las clases mediante el flujo existente.
2. El service worker busca pestañas del dominio `schoolpack.smart.edu.co` con `chrome.tabs.query` (prioriza la pestaña activa y las de `/idiomas/`) y pide la consulta al content script del frame principal (`FETCH_SMART_CLASSES`). El primero que responde decide el resultado.
3. El content script, **antes de consultar**, prepara el calendario (ver «Inicialización del calendario»). Después ejecuta `GET /idiomas/aschedulerrequesthandler.aspx` con `credentials: 'same-origin'` (la sesión del usuario la adjunta el navegador; la extensión nunca la ve), con timeout de 15 s. El rango es del día 1 del mes actual al día 1 del mes siguiente en `America/Bogota`, calculado en cada consulta.
4. El XML se interpreta con `DOMParser` en el content script (el service worker no tiene DOM). Las fechas sin offset se leen como hora de Colombia (UTC-05:00) y se normalizan a ISO 8601 (`2026-12-07T18:00:00-05:00`).
5. El popup filtra las clases con inicio ≥ ahora, las ordena y muestra la próxima y, en una sección expandible, las demás.

### Recuperación automática (0.2.2)

`src/content/auto-run.ts` se ejecuta en el frame principal al cargar la página, **una sola vez por carga** (la promesa se memoiza; los cambios del DOM no reinician nada):

1. Solo en `https://schoolpack.smart.edu.co/idiomas/*`; no hace nada si hay un campo de contraseña (login).
2. Espera el botón `input#BUTTON2[value="Horario"]` (comprobación inmediata + `MutationObserver`, máximo 30 s; si no aparece, termina en silencio).
3. Pide permiso al background (`SMART_FETCH_STARTED`). Si otra pestaña ya está consultando, lo niega.
4. Ejecuta el mismo `createFetchHandler` (SchoolPackInitializer → SmartService) que usa el refresco manual, de modo que ambos comparten el single-flight.
5. Envía `SMART_FETCH_COMPLETED` (puede traer 0 clases: es un resultado válido) o `SMART_FETCH_FAILED`.

**Varias pestañas:** el permiso es un *lease* guardado en storage (`smartFetchState`: `tabId` + `startedAt`, caduca a los 60 s), no una variable del service worker. Solo la pestaña que lo posee puede publicar resultados.

**Mensajes validados:** el background acepta los mensajes del ciclo de vida solo del frame principal (`frameId === 0`) de una pestaña `https://schoolpack.smart.edu.co` de esta extensión, con forma validada; `GET_CACHED_SMART_CLASSES`, `GET_SMART_CLASSES` y `CLEAR_SMART_DATA` solo desde páginas de la propia extensión.

### Actualización tras acciones de SchoolPack

Los clics confiables en los controles de confirmación y cancelación de los iframes identificados se correlacionan con solicitudes completadas en la misma pestaña, con la identidad y el documento principal verificados. Una solicitud de cancelación completada con reserva identificable y contexto verificado también se procesa si no llegó la señal del clic. La solicitud no confirma la operación: se consulta el horario real tras una consolidación de 1000 ms. Se reutilizan la inicialización, la consulta XML, la persistencia y la cola existentes. Tras una cancelación se identifica la reserva por nivel y hora, exigiendo que la hora corresponda a una única clase guardada; solo se considera su evento. El número de orden de la solicitud no se compara con el número de clase del horario, pues no son equivalentes.

Las invalidaciones verificadas se conservan en almacenamiento local si el contexto no está disponible o el service worker se reinicia. Se espera a que se cierre el modal del usuario o a que exista otra pestaña compatible del mismo estudiante. Las señales ambiguas durante una recuperación permiten una sola verificación adicional y después quedan pendientes. Una solicitud observada sin identidad verificable se conserva separadamente como no verificada: no puede atribuirse de forma segura a un estudiante ni recuperarse automáticamente solo porque aparezca después una sesión. Las correlaciones aún no completadas viven en memoria y pueden perderse si el service worker se reinicia.

### Almacenamiento local

`StorageService` (`src/services/storage.service.ts`) usa `chrome.storage.local` y no guarda estado propio, así que un service worker reiniciado lee lo mismo:

- `smartClasses`: `{ schemaVersion, classes, fetchedAt, queryRange, lastSuccessfulFetch }`. Las clases se guardan sin el texto `notes` ni la respuesta XML.
- `smartFetchState`: consulta en curso, pestaña propietaria y último error.
- `googleAuth`: intención de conexión y estado/mensaje de autorización, sin tokens. El estado conectado se vuelve a comprobar mediante Chrome Identity al iniciar el service worker.
- `smartClassesOwner`: asociación entre clases verificadas y el `sub` de Google; no identifica al estudiante. Las consultas automáticas se guardan inicialmente sin esta asociación y solo se vinculan tras comprobar el destino autorizado y la identidad del estudiante.
- `schoolpackHmacKey` y `authorizedSyncDestination`: clave aleatoria de la instalación y autorización local del destino, que contiene el `sub` y una huella HMAC-SHA256 del identificador del estudiante. El documento no se guarda en texto plano ni se envía a Google.
- `autoSyncResult:<sub>` registra el último resultado automático para la cuenta, sin guardar tokens. Las preferencias anteriores `autoSyncPreference` y `autoSyncEnabled` se eliminan al iniciar el service worker y no bloquean la sincronización.
- `syncQueue` contiene trabajos con un contexto de vinculación opaco, estado, número de intentos, próximo intento y código de error. Las cancelaciones pendientes incluyen el fingerprint del evento y su fecha de inicio; no incluyen documentos, tokens ni payloads.
- `schoolpackScheduleInvalidations` y `schoolpackUnverifiedInvalidations` conservan invalidaciones pendientes, sin números de documento ni payloads. Una cancelación identificada conserva también su fingerprint y fecha hasta que se encola.
- Solo se sobrescriben las clases tras una inicialización, consulta y validación correctas (una lista vacía válida sí cuenta). Un error de sesión, inicialización, red o XML **nunca** borra las clases anteriores.
- El enlace «Borrar datos locales» elimina las clases, el estado de consulta, su asociación con la cuenta y los trabajos pendientes; no elimina calendarios ni eventos.

### Popup (0.4.0)

Al abrir lee la caché (sin consultar), filtra las clases ya finalizadas, muestra la próxima y la fecha de la última consulta exitosa, y se actualiza con `chrome.storage.onChanged`. «SchoolPack» aparece como *Conectado* solo con una pestaña abierta y sin error en la última consulta; con SchoolPack cerrado o sesión expirada muestra las últimas clases conocidas con el aviso de que pueden estar desactualizadas.

Google Calendar muestra su propio estado y errores, independientes de SchoolPack. «Conectar con Google» abre el flujo de Chrome y Google; no hay un selector de cuentas propio. La autorización continúa en el background si se cierra el popup, y el popup observa los cambios de estado al volver a abrirse.

El engranaje abre Configuración, con estado de Google, destino, recordatorios actuales (24 horas y 30 minutos) y acciones confirmadas dentro del popup. Desconectar, desvincular y borrar datos locales no eliminan automáticamente los eventos de Google Calendar. Diagnóstico muestra la comunicación con el worker, el estado disponible y un resumen agregado de la cola y la alarma de vigilancia; permite copiarlo sin datos personales ni identificadores.

### Sincronización manual con Google Calendar

1. Conecta Google y abre SchoolPack con el estudiante correcto. Pulsa **Sincronizar ahora**; no es necesario pulsar **Actualizar clases** previamente.
2. La primera vez, autoriza en el popup enviar las clases de la sesión de SchoolPack a la cuenta de Google conectada. La autorización no afirma que las cuentas pertenezcan a la misma persona. También debes confirmar la creación del calendario secundario.
3. La extensión consulta automáticamente la sesión activa de SchoolPack, verifica la cuenta de Google antes y después, guarda y verifica las clases y comprueba que no tengan más de 15 minutos antes de escribir.
4. Se muestran las clases creadas, existentes, restauradas, eliminadas, fallidas y omitidas, y el resultado de la próxima clase. El resultado se guarda por cuenta; una sincronización parcial no reemplaza la fecha de la última sincronización totalmente exitosa.

Si la consulta válida no contiene clases futuras, se informa como un estado normal y no se crea ni modifica ningún calendario. Una consulta con clases inválidas sigue mostrando un error.
Al iniciar, la extensión descarta los antiguos fallos de cola que clasificaban la ausencia de clases como error; la próxima consulta vuelve a verificar el estado.

El calendario se llama **SMART – English Classes**, con zona `America/Bogota`. Cada evento usa un SHA-256 de nivel, número, inicio, fin y sede como ID y propiedades privadas para reconocer eventos gestionados por la extensión. Los eventos nuevos incluyen una referencia aleatoria y opaca a la vinculación local, sin datos personales. Ante un 409 se consulta el evento y se comprueban su ID, fingerprint, procedencia, estado y contexto. Si está cancelado, no es una excepción recurrente y la clase figura en una consulta completa, reciente y vinculada, se intenta restaurar con el mismo ID y los campos gestionados actuales. Se usa el ETag cuando está disponible; ante un 412 se vuelve a consultar y validar antes de un único reintento. Una respuesta que no confirme la restauración se informa como fallo, sin crear duplicados ni borrar eventos.

Los eventos antiguos sin referencia de vinculación no permiten demostrar su destino histórico. Si sus demás metadatos coinciden, la restauración exige una confirmación manual individual y una nueva consulta de SchoolPack; después se añade la referencia actual. La sincronización automática nunca confirma esta migración. Un cambio de vinculación o de ETag entre la solicitud y la confirmación obliga a validar de nuevo. Los eventos con metadatos insuficientes o un contexto diferente no se modifican. Si se desvincula y vuelve a vincular el mismo destino, se genera una nueva referencia y los eventos asociados a la anterior se bloquean por seguridad. El service worker es el único que accede a Google Calendar; las operaciones y creaciones concurrentes comparten una ejecución.

La comprobación de que una clase sigue programada se basa en su presencia en la respuesta del horario de SchoolPack. El formato actualmente conocido no identifica un estado explícito de cancelación; debe confirmarse en SchoolPack real que las clases canceladas desaparecen de esa respuesta.

**Cancelaciones dirigidas:** se conserva el identificador determinista de la reserva seleccionada, se recupera nuevamente el horario y se elimina solo su evento si la fecha está cubierta y ya no aparece ninguna clase a esa hora. El rango solicitado se amplía cuando es necesario. Antes de borrar se comprueban la identidad, vinculación, cuenta, calendario, revisión, antigüedad y procedencia del evento; se usa `If-Match` y se vuelve a consultar ante un 412. La cola conserva los trabajos pendientes y los reintentos vuelven a consultar SchoolPack. No se eliminan eventos históricos, recurrentes, personales o de otra vinculación.

Como medida conservadora, solo se usa como evidencia de ausencia un XML con raíz `data`, sin elementos inesperados ni clases descartadas. El formato y la cobertura real de esa respuesta, incluida una última clase cancelada, aún requieren validación manual en SchoolPack; una respuesta ambigua bloquea la eliminación en vez de tratarse como una cancelación confirmada.

**Diagnóstico de cancelaciones:** después de compilar y recargar la extensión en `chrome://extensions`, recarga la pestaña de SchoolPack y abre la consola de la extensión mediante **Service worker**. Cancela una clase de prueba y filtra por `CANCELLATION`, `SCHOOLPACK_ACTION`, `SCHOOLPACK_REQUEST`, `SCHEDULE_REFRESH` y `EVENT_DELETE`. `CANCELLATION_TARGET` indica si no pudo identificarse la reserva; `CANCELLATION_CANDIDATE` muestra si coincidió con la caché; `CANCELLATION_EVIDENCE` y `CANCELLATION_BLOCKED` indican por qué se detuvo la verificación. `EVENT_DELETE_COMPLETED codigo=HTTP_204` confirma la eliminación. En caso de pedir ayuda, comparte únicamente estos códigos y sus conteos, nunca URLs, respuestas, datos de clase, identificadores, cookies ni tokens. Si no aparece ni `CANCELLATION_INTENT` ni `CANCELLATION_CORRELATION codigo=REQUEST_VERIFIED`, revisa también en la consola de SchoolPack los códigos `SCHOOLPACK_ACTION_INTENT`.

Los metadatos de Calendar se separan usando el `sub` obtenido de Google UserInfo con el mismo token de Calendar. No se solicita correo ni perfil. Si Chrome informa scopes concedidos y falta alguno de los dos requeridos, o UserInfo no devuelve un `sub` válido, se bloquea la sincronización. Si Chrome no informa `grantedScopes`, que es opcional, UserInfo y Calendar comprueban respectivamente la identidad y los permisos del token. Una consulta anterior no se transfiere automáticamente a otra cuenta. El campo «Documento» de la sesión de SchoolPack se lee en memoria antes y después de la consulta; su HMAC se compara antes de escribir. Si falta o cambia el estudiante o la cuenta de Google, se invalida el contexto y se requiere una nueva autorización de destino. La opción **Desvincular destino** elimina esa autorización, no los eventos. La estabilidad del campo entre distintos estudiantes aún debe validarse en SchoolPack real; si el selector deja de estar disponible se bloquea la sincronización.

Chrome Identity administra la caducidad de los tokens. Ante un 401 se invalida únicamente el token rechazado y se solicita otro sin interacción; se vuelve a verificar la identidad antes de reintentar una vez. Un segundo 401 se informa como error, sin bloquear futuras recuperaciones silenciosas. Si Chrome Identity indica que necesita interacción, el popup muestra **Autorización requerida** y **Reconectar Google**; nunca abre OAuth por sí solo ni borra la vinculación o el identificador del calendario.

Para diagnosticar un 401 persistente, la consola del service worker registra la operación de Calendar, un motivo de Google reconocido y si Chrome devolvió el mismo token, sin registrar tokens, identificadores ni respuestas completas. Para la comprobación de acceso también indica si se usó el mismo token que en la lectura exitosa del calendario y si la respuesta siguió una redirección. Filtra por `CALENDAR_REQUEST_FAILED`, `TOKEN_RECOVERY_RESULT` y `CALENDAR_ACCESS_DIAGNOSTIC`; no compartas encabezados, URL completas ni datos de la cuenta.

### Sincronización automática (fase 4.1.1)

Primero completa una sincronización manual y confirma el destino y la creación del calendario. Desde ese momento la sincronización automática está activa para esa combinación de cuenta de Google y estudiante, sin otra confirmación. Puedes detenerla desconectando Google o desvinculando el destino.

Al ingresar o recargar SchoolPack, el background sincroniza después de guardar y verificar una recuperación exitosa, sin abrir el popup ni repetir la consulta. Antes de escribir comprueba la autorización de Google de forma no interactiva, la vinculación, la identidad actual del estudiante y la antigüedad máxima de 15 minutos. Reutiliza el calendario existente y los identificadores deterministas de eventos; nunca confirma una creación ni abre una ventana OAuth automáticamente. Un error de Google no borra las clases guardadas.

La sincronización manual y automática pasa por un procesador compartido cuya cola se guarda en `chrome.storage.local`. Las solicitudes pendientes del mismo contexto se consolidan; una solicitud recibida durante un trabajo genera como máximo otra ejecución pendiente. El service worker recupera los trabajos interrumpidos y Chrome Alarms despierta los reintentos. Una alarma de vigilancia revisa la cola cada minuto para recuperar también interrupciones entre el guardado y la programación de la alarma; si no hay trabajos no consulta SchoolPack. Los fallos transitorios de red, límite de frecuencia y algunos errores 5xx se reintentan hasta seis veces con espera exponencial desde un minuto, respetando `Retry-After`. Otros errores quedan bloqueados o fallidos. Los reintentos vuelven a consultar SchoolPack y verifican la vinculación, la cuenta, la sesión y la vigencia antes de escribir; si falta la pestaña o la autorización, requieren intervención del usuario. Desconectar, desvincular o borrar datos cancela los trabajos pendientes.

Las confirmaciones del usuario solo se conservan en memoria: si el service worker se reinicia antes de finalizar un trabajo sin destino vinculado, es necesario confirmar nuevamente. La cola nunca confirma por sí sola la creación de calendarios ni la recuperación de eventos antiguos. El estado principal del popup corresponde al destino actual; Diagnóstico conserva los estados agregados de la cola y muestra también los fallos del destino actual. Mientras una sincronización está activa, las nuevas recuperaciones automáticas de SchoolPack se siguen rechazando.

Para comprobarla: tras la configuración manual, cierra el popup, recarga SchoolPack y verifica los eventos en el calendario secundario. Recarga de nuevo para comprobar que no se duplican; desvincula el destino y repite para comprobar que no se ejecuta. Si Google pide autorización o cambia el estudiante o la cuenta, reconecta o confirma el destino mediante una sincronización manual antes de continuar.

Al reutilizar un calendario se comprueba su ID y accesibilidad y se consulta su rol `owner` mediante Events.list, sin listar otros calendarios ni ampliar scopes. Google distingue ese rol de administrador de la propiedad de los datos: si se transfiere manualmente el calendario a otra persona, esta comprobación por sí sola no demuestra quién es el propietario actual. No transfieras el calendario mientras se use con esta extensión.

Una creación interrumpida puede haber llegado a Google aunque no se haya recibido respuesta. La extensión guarda un marcador antes de crear y nunca reintenta automáticamente una creación ambigua. Si falta el identificador, solicita confirmación explícita: comprueba antes en Google Calendar si ya existe un calendario, pues volver a crearlo puede producir un duplicado. La pérdida total de almacenamiento también elimina el identificador y requiere esa misma comprobación. Un calendario inaccesible no se reemplaza automáticamente.

### Inicialización del calendario

La consulta XML solo devuelve clases después de abrir el calendario con el botón **Horario**; antes puede devolver un XML vacío. En cada recuperación (automática o manual), `SchoolPackInitializer` (`src/services/schoolpack-initializer.service.ts`):

1. Comprueba que la página es `https://schoolpack.smart.edu.co/idiomas/*` (`SMART_PAGE_REQUIRED`).
2. Si el calendario ya está abierto **y listo**, no hace clic.
3. Si no, localiza `input#BUTTON2[value="Horario"]` y comprueba que está habilitado (`SCHEDULE_BUTTON_NOT_FOUND`; si la página muestra un campo de contraseña, `AUTHENTICATION_REQUIRED`).
4. Hace `click()` y espera con `MutationObserver` (documento principal e iframes del mismo origen), el evento `load` del iframe y un `PerformanceObserver`, sin `setTimeout` fijo. Máximo 15 s (`SCHEDULE_INITIALIZATION_TIMEOUT`). Todos los observadores, listeners y timers se liberan al terminar, expirar o cancelar (`pagehide`).
5. Ejecuta la consulta existente (`SmartService` + `XmlParser`).
6. Si el calendario lo abrió la extensión, lo cierra en un `finally` con su propio control de cierre (`span#gxp0_cls.gx-popup-close`; si GeneXus cambia el id, `span.gx-popup-close` **solo dentro del mismo modal**, que debe llevar el título «Calendario Ocupaciones Estudiante»), justo después de la consulta y el procesamiento XML; si lo abrió el usuario, lo deja abierto. No usa CSS, no elimina nodos y no toca el estado interno de GeneXus. Un fallo al cerrar solo se registra (`onCloseFailed`): las clases ya recuperadas no se descartan.

**Señal de «calendario listo»** (que el modal o el iframe aparezcan no basta): el contenedor de DHTMLX Scheduler (`.dhx_cal_container`) existe, su documento está en `readyState === 'complete'` y el propio scheduler terminó su petición a `aschedulerrequesthandler` (se lee del Resource Timing de la página; la extensión no repite ni reproduce peticiones de GeneXus). En un clic nuevo solo cuentan peticiones posteriores al clic.

- **Single-flight:** solicitudes concurrentes comparten una única inicialización/consulta (un solo clic).
- **Sin estado entre ejecuciones:** cada ejecución inspecciona el DOM vivo, así que recargas, navegación o cambio de sesión no dejan una inicialización «vigente» obsoleta.
- Un fallo de inicialización se devuelve como error y **no** se consulta SMART: el popup solo muestra «No hay clases próximas» si inicialización y consulta terminaron bien.
- Mientras inicializa, el popup muestra «Inicializando calendario de SMART...» y mantiene deshabilitadas las acciones de sincronización.

#### Pendiente de confirmar con el DOM real

- **Cierre del calendario:** `span#gxp0_cls.gx-popup-close` está confirmado. Sigue pendiente comprobar con el DOM real que el título «Calendario Ocupaciones Estudiante» aparece en el texto del modal (si no, el cierre se omite por seguridad) y si el modal se oculta o se elimina al cerrar.
- `.dhx_cal_container` (contenedor del scheduler) y la señal de Resource Timing de `aschedulerrequesthandler` son suposiciones razonables sobre DHTMLX, aún no verificadas en la página real. Si el calendario nunca se considera listo, aparecerá `SCHEDULE_INITIALIZATION_TIMEOUT`.
- La página exacta de «programación de clases»: hoy se identifica por la ruta `/idiomas/*` y la presencia del botón Horario; si hay otras páginas con ese botón, también se ejecutará allí.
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

- Node.js 24 LTS, desde 24.15.0
- Chrome 120 o posterior
- zip y unzip para empaquetar

## Instalación local

```bash
npm ci
npm run build:dev
```

1. Abre `chrome://extensions`.
2. Activa **Modo de desarrollador**.
3. Pulsa **Cargar descomprimida** y selecciona la carpeta `dist/`.
4. Tras cada `npm run build:dev`, pulsa el botón de recargar de la extensión.

Para probar producción, ejecuta `npm run build:prod` y carga `dist-production/` mediante **Cargar descomprimida**. También puedes ejecutar `npm run package:prod` y cargar la carpeta donde extraigas el ZIP. Comprueba que Chrome muestre el ID `gjlaachnndcnkolfhaempccilnhlcifa`. Usa un perfil de Chrome de pruebas para validar producción por separado.

### Comprobar que funciona

- Abre el popup y entra en **Configuración → Diagnóstico**: el indicador debe mostrar *«comunicación con el background activa (PING/PONG)»* y el pie de página, la versión `v1.0.0`.
- Inicia sesión en SchoolPack y comprueba que la última consulta se actualice en el popup.

### Validar con una sesión real de SMART

1. Recarga la extensión en `chrome://extensions` y **recarga (F5) las pestañas de SchoolPack ya abiertas** (el content script antiguo queda huérfano tras actualizar).
2. Sin ninguna pestaña de SchoolPack: el popup debe mostrar «SchoolPack cerrado» y el botón **Abrir SchoolPack**.
3. Inicia sesión en SchoolPack y, **sin abrir el popup ni pulsar Horario**, espera unos segundos: la extensión abre el calendario sola. Abre el popup después: debe mostrar «Conectado», la próxima clase, «Más clases (n)» y «Última consulta exitosa» (sin hacer otra consulta).
   - Mientras el popup está abierto y se recupera, debe mostrar «Inicializando calendario de SMART...» y actualizarse solo al terminar.
   - Con dos pestañas de SchoolPack recién cargadas, en Network solo una debe pedir `aschedulerrequesthandler.aspx`.
   - Cierra todas las pestañas de SchoolPack: el popup conserva las clases con el aviso «pueden estar desactualizadas» y SchoolPack deja de aparecer como conectado.
   - Con el calendario abierto manualmente antes, no debe hacer un segundo clic y debe dejarlo abierto.
   - Si falla, anota el código mostrado en el diagnóstico del popup.
4. Con Google conectado, pulsa **Sincronizar ahora** (se deshabilita mientras procesa).
5. Cierra la sesión en SchoolPack y pulsa **Sincronizar ahora**: debe pedir iniciar sesión de nuevo, no mostrar «sin clases».
6. En DevTools de la pestaña → Network, comprueba una sola petición a `aschedulerrequesthandler.aspx` con `from`/`to` del mes actual.

## Scripts

| Comando | Resultado |
| --- | --- |
| `npm run build:dev` o `npm run build` | Comprueba tipos y compila desarrollo en `dist/` |
| `npm run build:prod` | Comprueba tipos y compila producción en `dist-production/` |
| `npm run package:dev` | Compila desarrollo y genera `smart-calendar-sync-1.0.0-dev.zip` |
| `npm run package:prod` o `npm run package` | Compila producción y genera `smart-calendar-sync-1.0.0.zip` |
| `npm run typecheck` | Comprueba los tipos de TypeScript |
| `npm test` | Ejecuta la suite de Vitest |

## Estructura

```
manifest.json          Manifest V3 base con el cliente OAuth de desarrollo
scripts/production.json  ID, cliente OAuth y clave pública de producción
public/icons/          Iconos de la extensión (PNG para Chrome, SVG local)
index.html             Popup
src/background/        Service worker (módulo ES) y handlers de mensajes (handlers.ts)
src/content/           Content script (IIFE autocontenido), auto-run y fetch-handler (inicializador → consulta)
src/popup/             Lógica y estilos del popup
src/services/          Mensajería, GoogleAuthService, SmartService, SchoolPackInitializer, StorageService y selección de pestañas
src/models/            Mensajes tipados, SmartClass y códigos de error
src/utils/             Parser XML, utilidades DOM (esperas con observadores), fechas/zona horaria, formato, filtrado/orden, logger
tests/                 Pruebas unitarias (fixtures sintéticos en tests/fixtures/)
```

## Configuración y autorización OAuth 2.0 con Google (Fase 3.5)

`manifest.json` incluye `identity`, `https://www.googleapis.com/*` y `oauth2` con los scopes `openid` y `https://www.googleapis.com/auth/calendar.app.created`. `GoogleAuthService` y `GoogleCalendarService` se ejecutan en el service worker.

### 1. Crear el proyecto en Google Cloud
1. Entra en <https://console.cloud.google.com/> y crea un proyecto (aquí: `smart-academy-calendar-sync`).

### 2. Habilitar Google Calendar API
1. *APIs y servicios → Biblioteca* → «Google Calendar API» → **Habilitar**.

### 3. Configurar Google Auth Platform
1. *Google Auth Platform → Branding / Audience*: Audience **External**, estado **Testing**.
2. Añade tu cuenta como **usuario de prueba** (en Testing solo ellos pueden autorizar).
3. *Data Access*: configura `openid` y `https://www.googleapis.com/auth/calendar.app.created` (permite crear calendarios secundarios y gestionar sus eventos).

### 4. Crear el OAuth Client ID (tipo Chrome Extension)
1. *Clients → Create client → Chrome extension*.
2. En **Item ID** escribe el ID de la extensión (`chrome://extensions`, modo desarrollador).
3. Copia el Client ID (`…apps.googleusercontent.com`).

### 5. Configurar `public/manifest.json`
```json
"permissions": ["storage", "identity", "alarms", "webRequest"],
"host_permissions": ["https://schoolpack.smart.edu.co/*", "https://www.googleapis.com/*"],
"oauth2": {
  "client_id": "<TU_CLIENT_ID>.apps.googleusercontent.com",
  "scopes": ["openid", "https://www.googleapis.com/auth/calendar.app.created"]
}
```
El Client ID **no es un secreto**. No se incluyen Client Secret, API Key ni Service Accounts, y no se almacenan Access Tokens.

### Relación Extension ID ↔ OAuth Client ID
El Client ID de tipo Chrome Extension queda **vinculado al Extension ID** indicado al crearlo; Google rechaza la autorización si la extensión que la solicita tiene otro ID. Una extensión cargada sin empaquetar recibe un ID derivado de su ruta, que cambia entre equipos. Para tener un ID estable en desarrollo, fija la clave pública con el campo `key` del manifest (no se commitea la clave privada) o usa siempre la misma carpeta. En producción el ID lo asigna Chrome Web Store.

### Desarrollo y producción
| Entorno | Extension ID | OAuth Client ID |
| --- | --- | --- |
| Desarrollo | Derivado de la ruta absoluta de `dist/` | `222322867993-774u0h942fkoq0buuieugbel8mdv44dm.apps.googleusercontent.com` |
| Producción | `gjlaachnndcnkolfhaempccilnhlcifa` | `408242083131-q16tqu4v4vt7ge1oou4medate3s3fll7.apps.googleusercontent.com` |

El build de producción deriva el ID de la clave pública y comprueba que coincida con el ID esperado. Chrome separa el almacenamiento por ID de extensión. En la primera instalación de producción, conecta Google, autoriza la vinculación con el estudiante y confirma la creación de un calendario para producción.

### ¿Por qué los usuarios finales no crean proyectos en Google Cloud?
El proyecto y el Client ID pertenecen al desarrollador y solo identifican **la aplicación**. El usuario únicamente ve la pantalla de consentimiento de Google y autoriza su propia cuenta; sus datos nunca pasan por el proyecto. Mientras el estado sea *Testing*, solo los usuarios de prueba pueden autorizar; para uso general habrá que publicar la app (y verificarla si Google lo exige).

### Validación con una cuenta real
1. Carga la compilación del entorno que quieras validar en `chrome://extensions` y comprueba que el ID coincida con el Item ID registrado para ese cliente OAuth en Google Cloud.
2. En Google Auth Platform, añade la cuenta como usuario de prueba si la app sigue en *Testing*. Inicia sesión en Chrome con una cuenta de Google.
3. Abre el popup, pulsa **Conectar con Google** y concede `openid` y Calendar. La verificación de identidad real depende de que Chrome informe ambos scopes y Google UserInfo responda con `sub`; comprueba que el popup no muestra un error de identidad.
4. Inicia sesión en SchoolPack, pulsa **Sincronizar ahora** y autoriza el destino y la creación del calendario en el popup.
5. Abre Google Calendar y comprueba el calendario secundario, las fechas, la zona horaria y los recordatorios. Sincroniza otra vez: las clases deben mostrarse como existentes y no duplicarse.
6. Cierra el popup o reinicia el service worker y verifica que el resultado y la autorización persisten. Prueba cambiar de cuenta o estudiante: será necesaria una nueva consulta y autorización del destino.
7. Pulsa **Desconectar Google**. Comprueba que la extensión sigue desconectada tras reiniciar y que los eventos permanecen en Google Calendar.

Para sincronizar, si Chrome informa los scopes concedidos deben incluir ambos scopes solicitados, y UserInfo debe devolver `sub`. Un 401 invalida el token y permite una nueva solicitud no interactiva; las operaciones seguras tienen reintentos limitados. La creación del calendario no se reintenta ante errores ambiguos.

Los límites de frecuencia transitorios de Google se distinguen de los límites diarios, la cuota y la falta de permisos. `Retry-After` se respeta también al programar el reintento persistente. La recuperación necesita una sesión disponible en SchoolPack; no sustituye la validación manual en Chrome con cuentas reales.

**Desconectar** desactiva la conexión local y limpia la caché y preferencias de Chrome Identity para la extensión; no borra calendarios ni eventos y no equivale a revocar el consentimiento en Google. Para revocarlo, el usuario debe retirar el acceso de la aplicación en [las conexiones de terceros de su cuenta de Google](https://myaccount.google.com/connections).

## Build

Los dos comandos de compilación ejecutan tres builds de Vite con la misma configuración (`vite.config.ts`). Los archivos quedan en la carpeta del entorno.

1. Popup (`index.html` y `assets/*`) y service worker (`background.js`, módulo ES).
2. Content script (`content.js`) como IIFE autocontenido, sin `import`/`export`.
3. Detector de intenciones en iframes (`action-content.js`) como IIFE independiente.

## Seguridad y permisos

- Permisos: `storage` (caché y cola local), `identity` (OAuth con Google), `alarms` (recuperación de trabajos), `webRequest` (correlación pasiva de asignaciones y cancelaciones de SchoolPack) y `host_permissions` para `https://schoolpack.smart.edu.co/*` y `https://www.googleapis.com/*` (Calendar y UserInfo). No se piden `cookies`, `tabs`, `webRequestBlocking` ni acceso a todos los sitios. Los únicos scopes son `openid` y `calendar.app.created`.
- El content script de horario solo se ejecuta en el frame principal bajo `/idiomas/`; otro script se inyecta únicamente en los iframes de asignación y cancelación identificados.
- Los mensajes de SchoolPack no admiten URLs: el endpoint es una constante. Los únicos clics automatizados en SchoolPack son sobre el botón Horario y el cierre de ese mismo calendario; la extensión no reserva, cancela ni modifica clases.
- No se leen cookies ni se almacenan contraseñas; Chrome Identity administra los tokens y su expiración. No se guardan tokens en storage ni se envían al popup o content script, y no se imprimen. Las clases se guardan solo en `chrome.storage.local` (sin `notes`, XML ni enlaces virtuales) y se pueden borrar desde el popup; no se imprimen respuestas XML, no se cargan scripts remotos ni hay consultas periódicas.
- Los datos del servidor se muestran con `textContent`; nunca con `innerHTML`.

## Diagnóstico pasivo de acciones de SchoolPack

El service worker observa únicamente solicitudes POST al endpoint oficial `/idiomas/wv0613.aspx` desde pestañas de SchoolPack. Lee `_EventName` de `GXState` y los campos mínimos de la fila para identificar una posible cancelación. El formulario y la URL completa quedan fuera del almacenamiento y los logs. `ERFR.0008` se registra como `POSSIBLE_BOOKING`, `E'ELIMINAR'.` como `CANCELLATION` y `ERFR.` como `REFRESH`; son señales observadas, no confirmaciones de una operación exitosa. Un estado HTTP 200 tampoco confirma el resultado de negocio.

La correlación HTTP vive en memoria, durante un máximo de 60 segundos y con un límite de 256 solicitudes; un reinicio puede perderla. El detector no modifica ni bloquea solicitudes. Las intenciones confiables se correlacionan durante 30 segundos con solicitudes terminadas; el mensaje `SCHOOLPACK_ACTION_DETECTED` indica una correlación, no una operación confirmada. Rechazar la confirmación nativa no inicia una recuperación si no se envía la solicitud correspondiente.

Para comprobarlo, asigna y cancela una clase futura desde SchoolPack con la extensión vinculada. Verifica que el cambio se refleje una sola vez en el calendario secundario. El build de publicación desactiva los logs internos y el popup conserva el diagnóstico de estados y códigos.

## Reconciliación al sincronizar

Tras cada sincronización válida (al entrar al home o manual), la extensión consulta con `Events.list` los eventos gestionados (`managedBy=smart-calendar-sync`) del rango consultado en SchoolPack y elimina, con `If-Match`, los futuros de la vinculación actual que ya no estén en el horario. Los eventos personales, pasados, recurrentes, de otra vinculación o sin procedencia verificable se conservan. Si el snapshot no es verificable o la lectura de Google falla, se registra `RECONCILIATION_BLOCKED codigo=...` y no se elimina nada.

## Preparación de la entrega

1. Ejecuta `npm ci`, `npm audit`, `npm test` y `npm run package:prod`. El último comando valida tipos, compila y empaqueta el resultado. El manifest queda en la raíz del ZIP.
2. Extrae el ZIP y cárgalo como extensión descomprimida en un perfil de Chrome de pruebas. Comprueba OAuth con el ID previsto para producción.
3. Con cuentas de prueba, verifica una asignación, una cancelación confirmada, una cancelación abortada y una reconciliación tras reiniciar el worker. Cambia la cuenta de Google y el estudiante de SchoolPack, incluso entre pestañas. Comprueba que se requiera autorizar el nuevo destino antes de escribir y que se conserven los eventos personales y de otras vinculaciones.
4. Completa la ficha gratuita, capturas con datos ficticios, contacto de soporte, justificaciones de permisos y declaraciones de privacidad. Publica una URL accesible para la [política de privacidad](PRIVACY.md) tras completar el contacto. Habilita la verificación en dos pasos del editor y prepara instrucciones de revisión con un entorno de SchoolPack de prueba.
5. Confirma audiencia, marca, dominios y verificación aplicable en Google Auth Platform. Repite la prueba con un usuario externo a la lista de Testing. Registra el ZIP final, su SHA-256 y el resultado de las pruebas.

Referencias oficiales [publicación](https://developer.chrome.com/docs/webstore/publish), [declaraciones de privacidad](https://developer.chrome.com/docs/webstore/cws-dashboard-privacy), [verificación OAuth](https://support.google.com/cloud/answer/13461325).

### Sitio público en GitHub Pages

El sitio estático está en [docs/](docs/index.html). Para publicarlo, sube esa carpeta a `main` y abre **Settings → Pages** en GitHub. En **Build and deployment**, selecciona **Deploy from a branch**, elige `main` y `/docs`, y guarda. Usa la URL que indique Pages y añade `privacy.html` al final para el campo de política de privacidad de Chrome Web Store. Todos los recursos se cargan con rutas relativas. [Guía de GitHub Pages](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site).

Antes de enviar la ficha:

- Confirma quién responde por la privacidad y qué canal público se usará para solicitudes de privacidad y soporte. Actualiza la [política publicada](docs/privacy.html), [soporte](docs/support.html) y [PRIVACY.md](PRIVACY.md).
- Contrasta la pestaña **Privacy practices** del panel con el paquete final y la política publicada. El flujo actual trata identificadores del estudiante y de Google, actividad de reserva y cancelación en SchoolPack, y contenido del horario. Declara ese tratamiento aunque parte de los datos solo se procese en memoria o localmente. Verifica el propósito único, las justificaciones de permisos, la transferencia autorizada a Calendar y la certificación de Uso Limitado. La ficha del panel no está en el repositorio. [Campos de privacidad de Chrome Web Store](https://developer.chrome.com/docs/webstore/cws-dashboard-privacy).
- Sustituye el botón temporal al obtener la URL pública de la ficha. Si añades capturas, usa imágenes reales de la extensión con datos de prueba. Completa también las pruebas de publicación descritas arriba.
