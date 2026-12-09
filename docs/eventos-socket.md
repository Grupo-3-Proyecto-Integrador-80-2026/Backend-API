# Contrato de tiempo real · Socket.IO y WebRTC (Sprints 3 a 5)

Namespace `/`, path `/socket.io`, cliente Socket.IO 4.x. Conectar a la URL HTTPS del servicio **realtime** (`https://salon-backend-realtime-indl.onrender.com` en producción).

| Sprint | Qué agregó |
|---|---|
| 3 | Salas, presencia y chat (`room:*`, `presence:*`, `message:*`) |
| 4 | Señalización WebRTC (`webrtc:*`) y estado de micrófono y cámara (`media:*`) |
| 5 | Quién presenta la pantalla (`screen:*`) y renovación del token sin cortar la llamada (`auth:*`) |

**Autenticación.** El token de Firebase Authentication viaja en `auth.token` del handshake, nunca en la URL ni en los eventos de sala. Si falta, `connect_error.message` vale `AUTH_REQUIRED`; si Firebase no lo acepta o está revocado, `INVALID_TOKEN`. Dos minutos antes de que venza, el servidor envía `auth:expiring` y el cliente responde con `auth:renew` (sección 6). Si no lo renueva, el servidor cierra el socket al vencer.

**ACK obligatorio.** Todos los eventos cliente → servidor esperan un callback de ACK (`socket.timeout(8000).emitWithAck(...)`). **Un evento enviado sin callback se ignora.** Toda respuesta trae `ok: true` o `ok: false` con un `code` (sección 7).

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

**Cómo leerlo:** Beto no espera ningún evento para saber el estado de la sala: todo llega en la respuesta de `room:join` (paso 2). Luego negocia la conexión directa con cada participante (pasos 4 a 7).

---

## 3. Micrófono y cámara (US-13)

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

## 4. Pantalla compartida (US-14)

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

## 5. Salir de la sala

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

## 6. Renovar el token sin cortar la llamada (S5-C07)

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

## 7. Referencia de eventos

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

## 8. Endpoints REST relacionados

Con `Authorization: Bearer <Firebase ID token>` a `https://backend-api-grupo3.onrender.com` (detalle en [Swagger](https://backend-api-grupo3.onrender.com/api-docs/)):

- `GET /api/rooms/:id`, `PATCH /api/rooms/:id` con `{ name }` y `DELETE /api/rooms/:id` (US-06 a US-08).
- `GET /api/rooms/:id/messages?limit=50&before=<cursor>` (US-11).
- `GET /api/webrtc/ice-servers` → `{ success, iceServers }` (TS-03).

Servicio de tiempo real, sin token: `GET /health` → `{ status, iceServersConfigured, connections, uptimeSeconds }`.

---

## 9. Configuración (variables de entorno)

| Variable | Servicio | Ejemplo |
|---|---|---|
| `FRONTEND_ORIGIN` | Tiempo real | `https://miniproyecto-2-inky.vercel.app,https://miniproyecto-2-*-<equipo>.vercel.app`. Varios orígenes separados por comas; `*` vale por un fragmento de subdominio, para las vistas previas de Vercel. |
| `STUN_URLS`, `TURN_URLS`, `TURN_USERNAME`, `TURN_CREDENTIAL` o `ICE_SERVERS` | API y tiempo real | Servidores ICE. Nunca en el repositorio. |
| `GOOGLE_APPLICATION_CREDENTIALS` | API y tiempo real | Ruta a la credencial de Firebase Admin (Secret File en Render). |

---

## 10. Prueba de estabilidad con 4 participantes durante 10 minutos (S5-C07)

1. **Despertar los servicios** (Render gratuito tarda unos 50 s): abrir `GET /api/health` y `GET /health` del servicio de tiempo real hasta recibir `200`.
2. **Sesiones nuevas:** los 4 participantes cierran sesión y vuelven a entrar justo antes de grabar.
3. **Entrar en orden escalonado** a la misma sala, al menos uno desde otra red (datos móviles), y comprobar `connections: 4` (o más, si alguno tiene otra pestaña) en `/health`.
4. **Durante los 10 minutos**, cada participante:
   - apaga y prende el micrófono y la cámara varias veces seguidas;
   - comparte pantalla y la detiene, una vez desde la app y otra desde el botón del navegador;
   - uno sale y vuelve a entrar mientras alguien presenta (llegada tardía).
5. **Comprobar** que nadie pierde el audio ni el video de los demás, que los íconos y «X está presentando» coinciden en las 4 pantallas y que la consola del navegador no muestra errores.
6. **Logs de Render** del servicio de tiempo real: deben aparecer `[room] join`, `[webrtc] offer/answer`, `[media] state`, `[screen] start/stop` y ningún `Fallo en evento`. Guardar capturas al inicio y al final.
