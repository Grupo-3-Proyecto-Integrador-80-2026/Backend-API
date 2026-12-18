# Contrato de tiempo real · Socket.IO y WebRTC (Sprints 3 a 5)

Namespace `/`, path `/socket.io`, cliente Socket.IO 4.x. Conectar a la URL HTTPS del servicio **realtime** (`https://salon-backend-realtime-indl.onrender.com` en producción).

| Sprint | Qué agregó |
|---|---|
| 3 | Salas, presencia y chat (`room:*`, `presence:*`, `message:*`) |
| 4 | Video y señalización WebRTC (`webrtc:*`) y estado de micrófono y cámara (`media:*`) |
| 5 | Quién presenta la pantalla (`screen:*`) y renovación del token sin cortar la llamada (`auth:*`) |

**Autenticación.** El token de Firebase Authentication viaja en `auth.token` del handshake, nunca en la URL ni en los eventos de sala. Si falta, `connect_error.message` vale `AUTH_REQUIRED`; si Firebase no lo acepta o está revocado, `INVALID_TOKEN`. Dos minutos antes de que venza, el servidor envía `auth:expiring` y el cliente responde con `auth:renew` (sección 9). Si no lo renueva, el servidor cierra el socket al vencer.

**ACK obligatorio.** Todos los eventos cliente → servidor esperan un callback de ACK (`socket.timeout(8000).emitWithAck(...)`). **Un evento enviado sin callback se ignora.** Toda respuesta trae `ok: true` o `ok: false` con un `code` (sección 10).

## Contenido

1. [Arquitectura](#1-arquitectura)
2. [Entrar a la sala y llegada tardía](#2-entrar-a-la-sala-y-llegada-tardía)
3. [Presencia y pestañas](#3-presencia-y-pestañas)
4. [Chat](#4-chat)
5. [Video y señalización WebRTC](#5-video-y-señalización-webrtc)
6. [Micrófono y cámara (US-13)](#6-micrófono-y-cámara-us-13)
7. [Pantalla compartida (US-14)](#7-pantalla-compartida-us-14)
8. [Salir de la sala](#8-salir-de-la-sala)
9. [Renovar el token sin cortar la llamada (S5-C07)](#9-renovar-el-token-sin-cortar-la-llamada-s5-c07)
10. [Referencia de eventos](#10-referencia-de-eventos)
11. [Endpoints REST relacionados](#11-endpoints-rest-relacionados)
12. [Configuración (variables de entorno)](#12-configuración-variables-de-entorno)
13. [Prueba de estabilidad con 4 participantes durante 10 minutos (S5-C07)](#13-prueba-de-estabilidad-con-4-participantes-durante-10-minutos-s5-c07)

---

## 1. Arquitectura

El audio, el video y la pantalla compartida viajan **directo entre navegadores** (malla WebRTC P2P), con STUN y TURN para atravesar NAT y firewalls. El servidor Socket.IO nunca procesa multimedia: autentica, guarda el estado de la sala en memoria y retransmite la señalización y los estados.

```mermaid
flowchart LR
    subgraph ClienteA["Navegador A"]
        MediaA["Cámara, micrófono o pantalla\nRTCPeerConnection"]
    end

    subgraph ClienteB["Navegador B"]
        MediaB["Cámara, micrófono o pantalla\nRTCPeerConnection"]
    end

    subgraph Render["Render (Docker)"]
        API["API REST\nGET /api/webrtc/ice-servers\nGET /api/rooms/:id/messages"]
        RT["Tiempo real (Socket.IO)\nroom · presence · media · screen · webrtc · auth"]
    end

    DB[("Firestore")]
    TURN["STUN / TURN\n(credenciales en variables de entorno)"]

    ClienteA <-- "1. HTTPS + Bearer token" --> API
    ClienteB <-- "1. HTTPS + Bearer token" --> API
    API --- DB
    RT --- DB
    ClienteA <-- "2. Señalización y estados" --> RT
    ClienteB <-- "2. Señalización y estados" --> RT
    MediaA <== "3. Audio, video y pantalla P2P (o relay TURN)" ==> MediaB
    MediaA -. "candidatos ICE" .- TURN
    MediaB -. "candidatos ICE" .- TURN
```

**Cómo leerlo:** el frontend nunca habla con Firestore; todo pasa por la API REST o por el servidor de tiempo real (flechas 1 y 2). Lo pesado, el audio y el video, va directo entre navegadores (flecha 3).

### Estado que guarda el servidor por sala

| Dato | Dónde | Se limpia cuando |
|---|---|---|
| Participantes con `audioEnabled`, `videoEnabled` y `screenSharing` | Memoria del servicio | Se va la última pestaña de ese usuario |
| Quién presenta (`presenterUid`), uno por sala | Memoria del servicio | Detiene la presentación, cierra la pestaña que presenta o sale de la sala |
| Mensajes del chat | Firestore | Se elimina la sala o la cuenta |

Por guardar el estado en memoria, Render debe tener **una sola instancia** del servicio.

---

## 2. Entrar a la sala y llegada tardía

```mermaid
sequenceDiagram
    autonumber
    actor A as Ana (ya en la sala, presentando, micrófono apagado)
    participant RT as Tiempo real
    actor B as Beto (entra después)

    B->>RT: room:join { roomId }
    RT-->>B: ACK { ok, members, participants, presenterUid: "ana", iceServers }
    Note over B: Beto ve desde el primer momento<br/>el micrófono tachado de Ana y «Ana está presentando»
    RT-->>A: presence:joined { roomId, uid: "beto", participant }

    Note over A,B: Quien entra ofrece a cada participante que ya estaba
    B->>RT: webrtc:offer { roomId, to: "ana", sdp }
    RT-->>A: webrtc:offer { roomId, from: "beto", fromSocketId, sdp }
    A->>RT: webrtc:answer { roomId, to: "beto", sdp }
    RT-->>B: webrtc:answer { roomId, from: "ana", fromSocketId, sdp }

    loop Trickle ICE, en paralelo
        B->>RT: webrtc:ice-candidate { roomId, to: "ana", candidate }
        RT-->>A: webrtc:ice-candidate { roomId, from: "beto", candidate }
        A->>RT: webrtc:ice-candidate { roomId, to: "beto", candidate }
        RT-->>B: webrtc:ice-candidate { roomId, from: "ana", candidate }
    end
    Note over A,B: Conexión P2P lista. Ana envía su pantalla por la pista de video
```

**Cómo leerlo:** Beto no espera ningún evento para saber el estado de la sala: todo llega en la respuesta de `room:join` (paso 2). Luego negocia la conexión directa con cada participante (pasos 4 a 7). La presencia entre pestañas se detalla en la sección 3, el chat en la 4 y la señalización de video en la 5.

---

## 3. Presencia y pestañas

La presencia se cuenta por **usuario**, no por socket. El servidor agrupa los sockets por UID: `presence:joined` se envía solo cuando entra la primera pestaña y `presence:left` solo cuando se va la última. Abrir la misma sala en dos pestañas no duplica el recuadro ni los avisos.

```mermaid
sequenceDiagram
    autonumber
    actor A as Ana (pestaña 1)
    participant RT as Tiempo real
    actor B as Beto

    A->>RT: room:join { roomId }
    RT-->>B: presence:joined { roomId, uid: "ana", participant }
    Note over A: Abre la sala en una segunda pestaña
    A->>RT: room:join { roomId } (misma cuenta)
    Note over RT: No reenvía presence:joined:<br/>members y participants no se duplican
    A->>RT: room:leave { roomId } (cierra una pestaña)
    Note over RT: Ana sigue en la sala:<br/>no envía presence:left
    A->>RT: room:leave { roomId } (cierra la última pestaña)
    RT-->>B: presence:left { roomId, uid: "ana" }
```

- `presence:joined` lleva `{ roomId, uid, participant }`; `participant` incluye perfil, `audioEnabled`, `videoEnabled` y `screenSharing`. `presence:left` lleva solo `{ roomId, uid }`.
- Repetir `room:join` en la misma sala es idempotente: no vuelve a anunciar ni duplica `members` o `participants`.
- Entrar a otra sala con `room:join` abandona la anterior. Si era la última pestaña, los demás reciben `presence:left` de esa sala.
- Al perder la red, el servidor procesa la desconexión del socket (`disconnecting`). El cliente debe volver a emitir `room:join` y reconstruir las conexiones WebRTC; si era su última pestaña, los demás ven `presence:left` y luego `presence:joined`.
- `room:updated { roomId, name }` llega a cada socket al entrar en la sala y cuando el anfitrión la renombra. `room:deleted { roomId }` avisa cuando se elimina: el servidor saca al socket de la sala y el cliente debe volver al panel.

---

## 4. Chat

`message:send` guarda el mensaje en Firestore antes de confirmar y difundir. El autor recibe el mensaje guardado en el ACK; los demás participantes de la sala lo reciben en `message:new`. El historial se consulta por REST con `GET /api/rooms/{id}/messages`.

```mermaid
sequenceDiagram
    autonumber
    actor A as Ana
    participant RT as Tiempo real
    actor B as Beto
    participant API as API REST

    A->>RT: message:send { roomId, text }
    RT->>RT: trim() y valida 1 a 2000 caracteres
    RT->>RT: guarda en messages/{id} (Firestore)
    RT-->>A: ACK { ok, message }
    RT-->>B: message:new { id, roomId, authorId, authorName, text, createdAt }
    Note over B: Muestra el mensaje sin consultar Firestore
    B->>API: GET /api/rooms/{id}/messages?limit=50&before=<cursor>
    API-->>B: { success, messages, nextBefore }
```

- `message` tiene `{ id, roomId, authorId, authorName, text, createdAt }`. `authorId` sale del token y `authorName` del perfil; el cliente no puede falsificarlos.
- El ACK y `message:new` llevan el mismo objeto, así que el autor puede unirlo por `id` sin duplicarlo. `message:new` no se envía al socket que originó el mensaje.
- El mensaje se guarda antes del ACK y del evento. Un timeout del cliente no confirma si se guardó: el reenvío no es idempotente.
- `text` se recorta; vacío o de más de 2000 caracteres responde `INVALID_TEXT`.
- Enviar en una sala a la que no pertenece el socket responde `NOT_IN_ROOM`; una cuenta sin perfil activo o en eliminación, `ACCOUNT_INACTIVE`; una sala inexistente, `ROOM_NOT_FOUND`.
- Para el historial, unir páginas por `nextBefore` y ordenar por `createdAt` e `id`; el endpoint está en la sección 11.

---

## 5. Video y señalización WebRTC

El servidor no procesa audio ni video: retransmite ofertas, respuestas y candidatos ICE entre los sockets de la misma sala. Cada participante abre una `RTCPeerConnection` con cada uno de los demás (malla P2P). El flujo de `offer` → `answer` → candidatos ICE está en el diagrama de la sección 2.

| Evento | Payload cliente → servidor | Qué hace el servidor |
|---|---|---|
| `webrtc:offer` | `{ roomId, to, sdp: { type: "offer", sdp } }` | Envía `webrtc:offer { roomId, from, fromSocketId, sdp }` a las pestañas del usuario `to`. |
| `webrtc:answer` | `{ roomId, to, sdp: { type: "answer", sdp } }` | Envía `webrtc:answer { roomId, from, fromSocketId, sdp }` a las pestañas del usuario `to`. |
| `webrtc:ice-candidate` | `{ roomId, to, candidate }` | Envía `webrtc:ice-candidate { roomId, from, fromSocketId, candidate }` a las pestañas del usuario `to`. |

- `from` y `fromSocketId` los pone el servidor desde el socket autenticado; nunca se confía en un `from` enviado por el cliente.
- `to` es un **UID**, no un socket: si el destinatario tiene varias pestañas, todas reciben la señal. Si ya no está en la sala, `PEER_NOT_IN_ROOM`.
- No se puede señalizar a uno mismo (`SELF_SIGNAL_NOT_ALLOWED`). `to` es obligatorio y de hasta 128 caracteres (`INVALID_TARGET_UID`).
- `sdp` debe tener el tipo correcto (`offer` o `answer`) y un `sdp` de hasta 32 KB (`INVALID_SDP`).
- `candidate` es un `RTCIceCandidateInit`: `candidate` obligatorio de hasta 2048 caracteres y, si existen, `sdpMid` y `sdpMLineIndex` válidos (`INVALID_ICE_CANDIDATE`).
- Todos los ACK de `webrtc:*` son `{ ok: true }` si la señal se entregó.
- El video de la cámara viaja por la pista de video de cada conexión. Al compartir pantalla, esa pista se reemplaza con `RTCRtpSender.replaceTrack()` sin renegociar SDP (sección 7).
- Quien entra tarde pide `iceServers` y conoce a todos los participantes en el ACK de `room:join` (sección 2). Al recibir `presence:left` o `room:deleted`, el cliente cierra la `RTCPeerConnection` de ese par y detiene sus pistas locales.

---

## 6. Micrófono y cámara (US-13)

```mermaid
sequenceDiagram
    autonumber
    actor A as Ana
    participant RT as Tiempo real
    actor O as Los demás

    Note over A: Apaga el micrófono: track.stop() y replaceTrack(null)
    A->>RT: media:state { roomId, audioEnabled: false, videoEnabled: true }
    RT-->>A: ACK { ok, roomId, uid, audioEnabled: false, videoEnabled: true }
    RT-->>O: media:updated { roomId, uid: "ana", audioEnabled: false, videoEnabled: true }
    Note over O: Muestran el micrófono de Ana tachado
```

- El corte es real porque el navegador detiene la pista (`track.stop()`) y la retira del emisor (`RTCRtpSender.replaceTrack(null)`). El evento solo actualiza los íconos.
- `media:state` acepta uno o los dos campos. Si el estado no cambió (doble clic, reintento tras un timeout), el servidor responde el ACK pero **no** vuelve a difundir `media:updated`.
- `videoEnabled` es siempre el estado de la **cámara**, aunque la persona esté presentando su pantalla.

---

## 7. Pantalla compartida (US-14)

La pantalla **reemplaza la pista de video** en las conexiones que ya existen, con `RTCRtpSender.replaceTrack()`. No se crea una conexión nueva ni se renegocia SDP, así que la llamada no se corta. El servidor solo guarda quién presenta, para que todos, incluido quien entra tarde, lo sepan.

```mermaid
sequenceDiagram
    autonumber
    actor A as Ana
    participant RT as Tiempo real
    actor O as Los demás

    A->>A: getDisplayMedia()
    alt Cancela el selector o el navegador no lo permite
        Note over A: No se envía nada. La sala no cambia
    else Elige una pantalla
        A->>RT: screen:start { roomId }
        alt Otra persona ya presenta
            RT-->>A: ACK { ok: false, code: "SCREEN_SHARE_BUSY", presenterUid }
            Note over A: Detiene la captura y avisa «Luis ya está presentando»
        else Nadie presenta
            RT-->>A: ACK { ok, roomId, presenterUid: "ana" }
            RT-->>O: screen:started { roomId, uid: "ana" }
            Note over A,O: Ana: replaceTrack(pantalla) en cada conexión<br/>Los demás: «Ana está presentando», su recuadro pasa a principal
        end
    end

    Note over A: Detiene desde la app o desde el botón del navegador (track.onended)
    A->>A: replaceTrack(cámara si estaba encendida, si no null)
    A->>RT: screen:stop { roomId }
    RT-->>A: ACK { ok, roomId, presenterUid: null }
    RT-->>O: screen:stopped { roomId, uid: "ana", reason: "stopped" }
```

**Cómo leerlo:** primero se pide permiso al navegador y luego al servidor. Así, cancelar el selector no deja rastro en la sala (escenario «Cancelación»), y si alguien ya presenta, la captura se detiene antes de enviarla.

Reglas:

1. **Una persona presenta a la vez.** Si otra ya presenta, `screen:start` responde `SCREEN_SHARE_BUSY` con `presenterUid`.
2. **Repetir no duplica.** Un segundo `screen:start` de quien ya presenta y un `screen:stop` de quien no presenta responden `ok: true` sin difundir nada. Detener dos veces (botón de la app y luego el del navegador) no es un error.
3. **Salir termina la presentación.** Si se cierra la pestaña que presenta, se pierde la red o se sale de la sala, los demás reciben `screen:stopped` con `reason: "left"`, **antes** de `presence:left`.
4. **Pestañas.** La presentación pertenece a la pestaña (socket) que la inició. Otra pestaña del mismo usuario recibe `SCREEN_SHARE_BUSY` y no puede detenerla.
5. **Sin soporte.** Si `navigator.mediaDevices?.getDisplayMedia` no existe (por ejemplo, en celular), el botón aparece deshabilitado con la explicación y no se envía ningún evento.
6. **Quien entra mientras alguien presenta.** El presentador responde la oferta del recién llegado con la pantalla ya puesta en la pista de video. Por eso la pista local de video del presentador debe ser la pantalla mientras presenta.

---

## 8. Salir de la sala

```mermaid
sequenceDiagram
    autonumber
    actor A as Ana (presentando)
    participant RT as Tiempo real
    actor O as Los demás

    A->>RT: room:leave { roomId } (o cierra la pestaña o pierde la red)
    RT-->>O: screen:stopped { roomId, uid: "ana", reason: "left" }
    RT-->>O: presence:left { roomId, uid: "ana" }
    Note over O: Quitan la pantalla, cierran la RTCPeerConnection de Ana y retiran su recuadro
```

**Regla de cierre limpio:** al recibir `presence:left` o `room:deleted`, al salir con `room:leave` o al desmontar la sala, el cliente ejecuta `peerConnection.close()` con ese par y detiene sus pistas locales (`track.stop()`).

---

## 9. Renovar el token sin cortar la llamada (S5-C07)

El token de Firebase dura una hora. Antes del Sprint 5, al vencer, el servidor cerraba el socket y el cliente rehacía toda la llamada. Ahora se renueva en caliente:

```mermaid
sequenceDiagram
    autonumber
    participant C as Cliente
    participant RT as Tiempo real

    Note over RT: Faltan 2 minutos para que venza el token
    RT-->>C: auth:expiring { expiresAt }
    C->>C: user.getIdToken(true)
    C->>RT: auth:renew { token }
    RT-->>C: ACK { ok, expiresAt }
    Note over C,RT: La conexión y la llamada siguen igual
```

```js
socket.on("auth:expiring", async () => {
  const token = await user.getIdToken(true);
  const ack = await socket.timeout(8000).emitWithAck("auth:renew", { token });
  if (!ack.ok) console.warn("No se pudo renovar la sesión:", ack.code);
});
```

- El token nuevo debe ser del **mismo usuario** (si no, `TOKEN_UID_MISMATCH`) y vencer después del actual (si no, `TOKEN_NOT_NEWER`). Por eso se pide con `getIdToken(true)` y no con `getIdToken()`, que puede devolver el de caché.
- Si el cliente no renueva, el servidor cierra el socket al vencer (`io server disconnect`), como antes.
- Al conectar, pedir `getIdToken(true)` en el callback `auth` da una hora completa desde el inicio.

---

## 10. Referencia de eventos

### Resumen por categoría

| Categoría | Cliente → servidor | Servidor → cliente | Detalle |
|---|---|---|---|
| Presencia y salas | `room:join`, `room:leave` | `presence:joined`, `presence:left`, `room:updated`, `room:deleted` | Secciones 2, 3 y 8 |
| Chat | `message:send` | `message:new` | Sección 4 |
| Video y señalización | `webrtc:offer`, `webrtc:answer`, `webrtc:ice-candidate` | `webrtc:offer`, `webrtc:answer`, `webrtc:ice-candidate` | Sección 5 |
| Estados de media y pantalla | `media:state`, `screen:start`, `screen:stop` | `media:updated`, `screen:started`, `screen:stopped` | Secciones 6 y 7 |
| Sesión | `auth:renew` | `auth:expiring` | Sección 9 |

### Cliente → servidor (todos con ACK)

| Evento | Payload | ACK de éxito | Descripción |
|---|---|---|---|
| `room:join` | `{ roomId, audioEnabled?, videoEnabled? }` | `{ ok, roomId, members, participants, presenterUid, iceServers }` | Verifica la cuenta y la sala en Firestore. Cambiar de sala abandona la anterior. Los booleanos opcionales fijan el estado inicial; si faltan, se conserva el de otra pestaña o queda en `false`. |
| `room:leave` | `{ roomId }` | `{ ok }` | Sale de la sala. Si era la última pestaña del usuario, avisa `presence:left`. |
| `message:send` | `{ roomId, text }` | `{ ok, message }` | `text` de 1 a 2000 caracteres tras `trim()`. Se guarda en Firestore antes de responder y difundir `message:new`. |
| `media:state` | `{ roomId, audioEnabled?, videoEnabled? }` (al menos uno) | `{ ok, roomId, uid, audioEnabled, videoEnabled }` | Actualiza micrófono y cámara. Solo difunde `media:updated` si algo cambió. |
| `screen:start` | `{ roomId }` | `{ ok, roomId, presenterUid }` | Marca a quien envía como presentador. `SCREEN_SHARE_BUSY` con `presenterUid` si otra persona presenta. |
| `screen:stop` | `{ roomId }` | `{ ok, roomId, presenterUid }` | Termina la presentación de esta pestaña. `presenterUid` es quien presenta después (normalmente `null`). |
| `webrtc:offer` | `{ roomId, to, sdp }` | `{ ok }` | `sdp` = `{ type: "offer", sdp }`, hasta 32 KB. |
| `webrtc:answer` | `{ roomId, to, sdp }` | `{ ok }` | `sdp` = `{ type: "answer", sdp }`. |
| `webrtc:ice-candidate` | `{ roomId, to, candidate }` | `{ ok }` | `candidate` = `RTCIceCandidateInit` (`candidate` de hasta 2048 caracteres, `sdpMid?`, `sdpMLineIndex?`, `usernameFragment?`). |
| `auth:renew` | `{ token }` | `{ ok, expiresAt }` | Reemplaza el token del socket por uno vigente del mismo usuario. |

### Servidor → cliente

| Evento | Payload | Quién lo recibe y cuándo |
|---|---|---|
| `presence:joined` | `{ roomId, uid, participant }` | Los demás, en la **primera** pestaña de ese usuario. `participant` trae perfil, `audioEnabled`, `videoEnabled` y `screenSharing`. |
| `presence:left` | `{ roomId, uid }` | Los demás, cuando se va la **última** pestaña de ese usuario. Cerrar la `RTCPeerConnection` con ese `uid`. |
| `media:updated` | `{ roomId, uid, audioEnabled, videoEnabled }` | Los demás, cuando alguien cambia su micrófono o cámara. |
| `screen:started` | `{ roomId, uid }` | Los demás, cuando alguien empieza a presentar. |
| `screen:stopped` | `{ roomId, uid, reason }` | Los demás, cuando termina la presentación. `reason`: `"stopped"` (la detuvo) o `"left"` (salió, cerró la pestaña o perdió la red). |
| `message:new` | `{ id, roomId, authorId, authorName, text, createdAt }` | Los demás, tras guardar en Firestore. `createdAt` en ISO 8601. |
| `room:updated` | `{ roomId, name }` | Cada socket de la sala al entrar y cuando cambia el nombre. |
| `room:deleted` | `{ roomId }` | Todos los de la sala cuando se elimina. El servidor los saca de la sala. |
| `webrtc:offer` / `webrtc:answer` | `{ roomId, from, fromSocketId, sdp }` | Solo las pestañas del usuario `to`. `from` lo pone el servidor desde el token: nunca se confía en uno enviado por el cliente. |
| `webrtc:ice-candidate` | `{ roomId, from, fromSocketId, candidate }` | Igual que la anterior. |
| `auth:expiring` | `{ expiresAt }` | Ese socket, 2 minutos antes de que venza su token. |

### Estructura de la respuesta de `room:join`

```json
{
  "ok": true,
  "roomId": "AbCdEfGhIjKlMnOpQrSt",
  "members": ["uid_ana", "uid_luis"],
  "presenterUid": "uid_ana",
  "participants": [
    {
      "uid": "uid_ana",
      "username": "ana_23",
      "displayName": "Ana María Gómez",
      "avatarUrl": "https://...",
      "audioEnabled": false,
      "videoEnabled": true,
      "screenSharing": true
    },
    {
      "uid": "uid_luis",
      "username": "luis_m",
      "displayName": "Luis Martínez",
      "avatarUrl": null,
      "audioEnabled": true,
      "videoEnabled": false,
      "screenSharing": false
    }
  ],
  "iceServers": [
    { "urls": "stun:free.expressturn.com:3478" },
    {
      "urls": ["turn:free.expressturn.com:3478", "turn:free.expressturn.com:80", "turn:free.expressturn.com:443"],
      "username": "<variable TURN_USERNAME>",
      "credential": "<variable TURN_CREDENTIAL>"
    }
  ]
}
```

### Códigos de error (`{ ok: false, code }`)

| Código | Eventos | Significa |
|---|---|---|
| `INVALID_ROOM_ID` | Todos los de sala | `roomId` no tiene 20 caracteres alfanuméricos. |
| `ROOM_NOT_FOUND` | `room:join`, `message:send` | La sala no existe o se está eliminando. |
| `ACCOUNT_INACTIVE` | `room:join`, `message:send` | Usuario sin perfil o con la cuenta en eliminación. |
| `NOT_IN_ROOM` | Todos menos `room:join` y `auth:renew` | El socket no está en esa sala. |
| `DISCONNECTED` | `room:join` | El socket se desconectó mientras entraba. |
| `INVALID_TEXT` | `message:send` | Mensaje vacío o de más de 2000 caracteres. |
| `INVALID_MEDIA_STATE` | `media:state` | Ni `audioEnabled` ni `videoEnabled` son booleanos. |
| `SCREEN_SHARE_BUSY` | `screen:start` | Otra persona (o pestaña) ya presenta. Incluye `presenterUid`. |
| `INVALID_TARGET_UID` | `webrtc:*` | Falta `to`, está vacío o tiene más de 128 caracteres. |
| `SELF_SIGNAL_NOT_ALLOWED` | `webrtc:*` | `to` es el mismo usuario que envía. |
| `PEER_NOT_IN_ROOM` | `webrtc:*` | El destinatario ya no está en la sala. |
| `INVALID_SDP` | `webrtc:offer`, `webrtc:answer` | `sdp` mal formado, de otro tipo o mayor de 32 KB. |
| `INVALID_ICE_CANDIDATE` | `webrtc:ice-candidate` | Candidato mal formado. |
| `AUTH_REQUIRED` | `auth:renew` | Falta el token. |
| `INVALID_TOKEN` | `auth:renew` | Firebase no aceptó el token. |
| `TOKEN_UID_MISMATCH` | `auth:renew` | El token es de otro usuario. |
| `TOKEN_NOT_NEWER` | `auth:renew` | El token no vence después del actual (por ejemplo, uno en caché). Pedirlo con `getIdToken(true)`. |
| `INTERNAL_ERROR` | Todos | Fallo inesperado del servidor (queda en los logs). |

Un timeout del cliente en `message:send` no confirma si el mensaje se guardó; el reenvío no es idempotente.

---

## 11. Endpoints REST relacionados

Con `Authorization: Bearer <Firebase ID token>` a `https://backend-api-grupo3.onrender.com` (detalle en [Swagger](https://backend-api-grupo3.onrender.com/api-docs/)):

- `GET /api/rooms/:id`, `PATCH /api/rooms/:id` con `{ name }` y `DELETE /api/rooms/:id` (US-06 a US-08).
- `GET /api/rooms/:id/messages?limit=50&before=<cursor>` (US-11).
- `GET /api/webrtc/ice-servers` → `{ success, iceServers }` (TS-03).

Servicio de tiempo real, sin token: `GET /health` → `{ status, iceServersConfigured, connections, uptimeSeconds }`.

---

## 12. Configuración (variables de entorno)

| Variable | Servicio | Ejemplo |
|---|---|---|
| `FRONTEND_ORIGIN` | Tiempo real | `https://miniproyecto-2-inky.vercel.app,https://miniproyecto-2-*-<equipo>.vercel.app`. Varios orígenes separados por comas; `*` vale por un fragmento de subdominio, para las vistas previas de Vercel. |
| `STUN_URLS`, `TURN_URLS`, `TURN_USERNAME`, `TURN_CREDENTIAL` o `ICE_SERVERS` | API y tiempo real | Servidores ICE. Nunca en el repositorio. |
| `GOOGLE_APPLICATION_CREDENTIALS` | API y tiempo real | Ruta a la credencial de Firebase Admin (Secret File en Render). |

---

## 13. Prueba de estabilidad con 4 participantes durante 10 minutos (S5-C07)

1. **Despertar los servicios** (Render gratuito tarda unos 50 s): abrir `GET /api/health` y `GET /health` del servicio de tiempo real hasta recibir `200`.
2. **Sesiones nuevas:** los 4 participantes cierran sesión y vuelven a entrar justo antes de grabar.
3. **Entrar en orden escalonado** a la misma sala, al menos uno desde otra red (datos móviles), y comprobar `connections: 4` (o más, si alguno tiene otra pestaña) en `/health`.
4. **Durante los 10 minutos**, cada participante:
   - apaga y prende el micrófono y la cámara varias veces seguidas;
   - comparte pantalla y la detiene, una vez desde la app y otra desde el botón del navegador;
   - uno sale y vuelve a entrar mientras alguien presenta (llegada tardía).
5. **Comprobar** que nadie pierde el audio ni el video de los demás, que los íconos y «X está presentando» coinciden en las 4 pantallas y que la consola del navegador no muestra errores.
6. **Logs de Render** del servicio de tiempo real: deben aparecer `[room] join`, `[webrtc] offer/answer`, `[media] state`, `[screen] start/stop` y ningún `Fallo en evento`. Guardar capturas al inicio y al final.
