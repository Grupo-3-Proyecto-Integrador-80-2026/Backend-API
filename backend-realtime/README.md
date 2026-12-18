# Backend de tiempo real

Servicio Node.js/TypeScript independiente de la API REST. Implementa la capa Socket.IO 4 del Salón de Estudio Colaborativo: salas, presencia, chat, señalización WebRTC y estados de micrófono, cámara y pantalla compartida. Comparte el proyecto Firebase con la API y persiste los mensajes en Cloud Firestore.

El contrato completo de eventos, payloads, ACK, errores y diagramas de secuencia está en [`docs/eventos-socket.md`](../docs/eventos-socket.md). Los endpoints REST relacionados están documentados en [Swagger](https://backend-api-grupo3.onrender.com/api-docs/).

## Tecnologías

- Node.js 22 LTS y TypeScript
- Socket.IO 4.8
- Firebase Admin SDK (Authentication y Firestore)
- STUN/TURN configurables por variables de entorno

## Inicio rápido

```bash
npm ci
npm test
npm run build
npm start
```

Antes de arrancar, exporta `GOOGLE_APPLICATION_CREDENTIALS` y `FRONTEND_ORIGIN`. `PORT` vale `3001` por defecto.

## Variables de entorno

| Variable | Obligatoria | Descripción |
|---|---|---|
| `PORT` | No | Puerto HTTP. `3001` por defecto. |
| `FRONTEND_ORIGIN` | Sí | Uno o varios orígenes separados por comas. `*` vale por un fragmento de subdominio, para las vistas previas de Vercel: `https://miniproyecto-2-inky.vercel.app,https://miniproyecto-2-*-equipo.vercel.app`. |
| `GOOGLE_APPLICATION_CREDENTIALS` | Sí | Ruta al JSON de la cuenta de servicio de Firebase Admin. |
| `STUN_URLS` | No | URLs STUN separadas por comas. Si falta, se usa `stun:stun.l.google.com:19302`. |
| `TURN_URLS`, `TURN_USERNAME`, `TURN_CREDENTIAL` | No | Servidor TURN para atravesar NAT y firewalls restrictivos. Si se define `TURN_URLS`, usuario y credencial son obligatorios. |
| `ICE_SERVERS` | No | Arreglo JSON con la configuración ICE completa. Tiene prioridad sobre `STUN_URLS` y `TURN_*`. |

Nunca subir credenciales reales al repositorio. La plantilla está en [`.env.example`](.env.example).

## Scripts

| Comando | Qué hace |
|---|---|
| `npm run build` | Compila TypeScript a `dist/`. |
| `npm start` | Ejecuta `dist/server.js`. |
| `npm test` | Compila y ejecuta las pruebas de integración con `node --test`. |

## Arquitectura

| Archivo | Responsabilidad |
|---|---|
| `src/server.ts` | Arranca HTTP, Firebase Admin, Socket.IO y `GET /health`; cierre ordenado ante `SIGTERM` o `SIGINT`. |
| `src/socket.ts` | Autenticación del handshake con `auth.token`, CORS por `FRONTEND_ORIGIN` y renovación del token (`auth:expiring` / `auth:renew`). |
| `src/events.ts` | Eventos de sala, presencia, chat, media, pantalla y señalización WebRTC. |
| `src/store.ts` | Lectura de salas y perfiles, observación de cambios y persistencia de mensajes en Firestore. |
| `src/ice.ts` | Carga de servidores STUN/TURN desde variables de entorno. |

El servidor no procesa audio ni video: solo autentica, guarda el estado de la sala en memoria y retransmite la señalización y los estados. El audio, el video y la pantalla viajan directo entre navegadores (malla WebRTC P2P) o por el relay TURN configurado.

La presencia, quién presenta la pantalla y los sockets conectados viven en memoria. Render debe mantener **una sola instancia**; para escalar horizontalmente harían falta un adaptador de Socket.IO y un almacén de presencia compartidos.

## Eventos

Todos los eventos cliente → servidor requieren ACK (`socket.timeout(8000).emitWithAck(...)`). Un evento enviado sin callback se ignora. Cada ACK responde `{ ok: true, ... }` o `{ ok: false, code }`.

| Categoría | Cliente → servidor | Servidor → cliente |
|---|---|---|
| Presencia y salas | `room:join`, `room:leave` | `presence:joined`, `presence:left`, `room:updated`, `room:deleted` |
| Chat | `message:send` | `message:new` |
| Video y señalización | `webrtc:offer`, `webrtc:answer`, `webrtc:ice-candidate` | `webrtc:offer`, `webrtc:answer`, `webrtc:ice-candidate` |
| Estados | `media:state`, `screen:start`, `screen:stop`, `auth:renew` | `media:updated`, `screen:started`, `screen:stopped`, `auth:expiring` |

- **Presencia:** se cuenta por usuario, no por pestaña. `presence:joined` se emite al entrar la primera pestaña y `presence:left` al salir la última. `room:join` devuelve `members`, `participants`, `presenterUid` e `iceServers` para la llegada tardía.
- **Chat:** `message:send` valida el texto, lo guarda en Firestore y lo devuelve en el ACK antes de difundir `message:new` a los demás sockets de la sala.
- **Video:** el servidor retransmite ofertas, respuestas y candidatos ICE solo entre participantes de la misma sala; `from` y `fromSocketId` se derivan del socket autenticado.
- **Estados:** `media:state` cambia micrófono y cámara y solo difunde `media:updated` si el estado cambió; `screen:start` / `screen:stop` sincronizan quién presenta (una persona a la vez, `SCREEN_SHARE_BUSY` si ya hay otra); `auth:renew` renueva el token sin cortar la llamada.

Detalle de payloads, errores y diagramas: [`docs/eventos-socket.md`](../docs/eventos-socket.md).

## Endpoint HTTP

`GET /health` es público, no requiere token y responde:

```json
{
  "status": "ok",
  "iceServersConfigured": 2,
  "connections": 4,
  "uptimeSeconds": 640
}
```

`connections` cuenta los sockets conectados en ese momento y sirve para la prueba de estabilidad de 4 participantes (S5-C07). Solo este endpoint envía `Access-Control-Allow-Origin: *` para que Swagger UI pueda consultarlo.

## Pruebas

```bash
npm test
```

Las pruebas de [`tests/events.integration.cjs`](tests/events.integration.cjs) levantan un servidor Socket.IO real y cubren autenticación, salas, presencia con varias pestañas, chat, señalización WebRTC, estados de audio y video, pantalla compartida, llegada tardía y renovación o vencimiento del token. El almacén de Firestore se sustituye por uno de prueba.

## Docker

Desde `backend-realtime`:

```bash
docker build -t backend-realtime .
docker run --rm -p 3001:3001 \
  -e PORT=3001 \
  -e FRONTEND_ORIGIN=http://localhost:5173 \
  -e GOOGLE_APPLICATION_CREDENTIALS=/app/credentials/serviceAccountKey.json \
  -v "$(pwd)/../credentials:/app/credentials:ro" \
  backend-realtime
```

El `HEALTHCHECK` del contenedor consulta `GET /health`.

## Sistema completo

Desde la raíz de `Backend-API`, configura `.env` según `.env.example`, coloca la clave en `credentials/serviceAccountKey.json` y ejecuta `docker compose up --build`. Se espera el repositorio frontend como directorio hermano, con el nombre indicado en el Compose. Frontend: `http://localhost:8080`; API: `http://localhost:3000`; Socket.IO: `http://localhost:3001`.

## Despliegue en Render

Quien administra el despliegue importa el Blueprint `render.yaml` del repositorio, configura `FRONTEND_ORIGIN` con el origen HTTPS de Vercel y añade un *Secret File* llamado `serviceAccountKey.json` con la credencial del proyecto. Redesplegar después de agregar el secreto. Render asigna `PORT` y termina TLS. Mantener una sola instancia: la presencia y el adaptador de salas residen en memoria.

## Documentación relacionada

- [Contrato de eventos Socket.IO y WebRTC](../docs/eventos-socket.md)
- [Modelo de salas y mensajes](../docs/modelo-salas.md)
- [README de la API REST](../README.md)
- [Swagger](https://backend-api-grupo3.onrender.com/api-docs/)
