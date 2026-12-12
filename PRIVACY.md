# Política de privacidad de Smart Calendar Sync

Borrador para revisión antes de publicar. Completar el contacto del responsable y publicar en una URL accesible.

Smart Calendar Sync consulta el horario de la sesión activa de SMART SchoolPack y sincroniza las clases con el calendario secundario autorizado por el usuario. Las solicitudes se realizan por HTTPS entre Chrome, SchoolPack y Google. La extensión funciona sin servidor propio, publicidad ni analítica.

## Datos y fines

- La extensión lee el horario y el identificador del estudiante en SchoolPack. Usa el identificador temporalmente para generar una huella HMAC local que evita sincronizar las clases con un destino equivocado. El documento original queda fuera del almacenamiento y de los datos enviados a Google.
- Al sincronizar, Google Calendar recibe los datos del evento, incluidas fechas, nivel, número de clase, grupo, sede y salón cuando están disponibles, además de identificadores técnicos de sincronización. Google UserInfo devuelve un identificador de cuenta para comprobar el destino. Chrome Identity administra los tokens OAuth.
- El perfil local de Chrome guarda la caché del horario sin enlaces de clase, la huella del estudiante, la clave local, identificadores de cuenta y calendario, el estado de autorización y vinculación y los datos necesarios para reintentar trabajos. La caché puede mostrar el último horario consultado cuando SchoolPack está cerrado. El diagnóstico del popup incluye estados, contadores, fechas operativas y códigos de error.
- Para detectar asignaciones y cancelaciones, la extensión observa las solicitudes de SchoolPack al endpoint correspondiente. Usa los datos mínimos de la acción y conserva temporalmente referencias necesarias para verificar y sincronizar el cambio. El formulario completo queda fuera del almacenamiento.

## Control y conservación

La caché se reemplaza en consultas exitosas y se puede borrar desde Configuración. **Borrar datos locales** elimina el horario y su asociación, el estado de consulta y los trabajos pendientes. **Desvincular destino** elimina la vinculación activa. **Desconectar Google** desactiva el acceso desde la extensión y limpia la caché de Chrome Identity. La desinstalación elimina el almacenamiento restante de la extensión del perfil. Los calendarios y eventos ya creados permanecen en Google Calendar hasta que se borren allí. El acceso concedido se puede revocar desde [las conexiones de tu cuenta de Google](https://myaccount.google.com/connections).

El uso de la información recibida de las API de Google cumple la Política de Datos de Usuario de Chrome Web Store y la Política de Datos de Usuario de los Servicios de API de Google, incluidos sus requisitos de Uso Limitado. [Políticas de Chrome Web Store](https://developer.chrome.com/docs/webstore/program-policies/policies), [política de las API de Google](https://developers.google.com/terms/api-services-user-data-policy).

## Contacto y publicación

El contacto del responsable para solicitudes de privacidad está pendiente de confirmación. La [versión web de esta política](docs/privacy.html) detalla las acciones observadas en SchoolPack, los permisos OAuth y los controles de borrado. Antes de enviar la ficha, confirma que las declaraciones del panel de Chrome Web Store coincidan con esa versión y con el paquete que se publicará.
