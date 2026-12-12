# Changelog

## 1.0.0 — preparada para validación antes de publicar

- Compilaciones y paquetes separados para desarrollo y producción, con identidad OAuth y almacenamiento local independientes.
- Detector de acciones de SchoolPack y recuperación del horario tras correlacionar intenciones confiables con solicitudes, con sincronización automática del snapshot verificado. La asignación requiere validación real en Chrome.
- Se añade el permiso `webRequest` sin bloqueo ni cambios en OAuth.

## 0.4.0 — candidata de desarrollo

### Disponible

- Recuperación automática de clases y preparación controlada del calendario de SchoolPack, con procesamiento XML y persistencia local verificada.
- OAuth 2.0 mediante Chrome Identity, vinculación explícita de estudiante y cuenta Google, y sincronización manual y automática.
- Creación idempotente de eventos, verificación de procedencia, restauración protegida de eventos cancelados y migración legacy con confirmación.
- Cola persistente con recuperación mediante Chrome Alarms, consolidación de solicitudes, reintentos limitados y backoff exponencial.
- Popup con vistas principal, configuración y diagnóstico, estados reactivos y exportación de diagnóstico sanitizada.
- Typecheck, suite automatizada y build local completados correctamente; ver resultados de esta fase en el informe de validación.

### Pendiente / limitaciones

- Validación manual en Chrome con sesiones reales de SchoolPack y Google Calendar antes de cerrar o publicar la versión.
- Confirmar contra el DOM y el comportamiento actuales de SchoolPack la señal de carga y el cierre del modal Horario.
- La eliminación en Calendar de clases canceladas, la reconciliación completa y las consultas periódicas a SchoolPack no están implementadas.
- La extensión no se ha publicado en Chrome Web Store.
