# Contrato Socket.IO y Señalización WebRTC · Sprints 3 y 4

Namespace `/`, path `/socket.io`, cliente Socket.IO 4.x. Conectar a la URL HTTPS del servicio **realtime** (`https://salon-backend-realtime-indl.onrender.com` en producción).

El token de Firebase Authentication viaja en `auth.token`, nunca en la URL ni en los eventos de sala. Si falta el token, `connect_error.message` vale `AUTH_REQUIRED`; si Firebase no logra verificarlo o está revocado, `INVALID_TOKEN`. Cuando el token expira, el servidor desconecta el socket: el cliente debe solicitar un token vigente (`getIdToken(true)`), reconectar y volver a emitir `room:join`.

---

## 1. Arquitectura de conexión P2P y señalización (S4-C06)

El multimedia (**audio y video**) viaja **directo P2P (malla WebRTC)** entre navegadores usando `STUN`/`TURN` (ExpressTURN configurado por variables de entorno en el servidor) para atravesar NAT/firewalls entre redes distintas (Wi-Fi y datos móviles). El servidor Socket.IO (`backend-realtime`) nunca procesa audio ni video: solo autentica, mantiene el estado de la sala y retransmite ofertas SDP, respuestas SDP, candidatos ICE y estados de micrófono/cámara.

```mermaid
flowchart LR
    subgraph ClienteA["Navegador A (Wi-Fi)"]
        MediaA["MediaStream / RTCPeerConnection"]
    end

    subgraph ClienteB["Navegador B (Datos móviles)"]
        MediaB["MediaStream / RTCPeerConnection"]
    end

    subgraph Render["Backend en Render (Docker)"]
        API["Backend API REST\nGET /api/webrtc/ice-servers\nGET /api/rooms/:id/messages"]
        RT["Backend Realtime (Socket.IO)\nroom:join · webrtc:* · media:state"]
    end

    TURN["ExpressTURN (STUN / TURN)\nstun:free.expressturn.com:3478\nturn:free.expressturn.com:3478,80,443"]

    ClienteA <-- "1. Auth Bearer + ICE / Historial" --> API
    ClienteB <-- "1. Auth Bearer + ICE / Historial" --> API
    ClienteA <-- "2. Señalización SDP / ICE + Estados AV" --> RT
    ClienteB <-- "2. Señalización SDP / ICE + Estados AV" --> RT
    MediaA <== "3. Audio y Video P2P directo (o relay TURN si hay NAT estricto)" ==> MediaB
    MediaA -. "ICE candidates (srflx / relay)" .- TURN
    MediaB -. "ICE candidates (srflx / relay)" .- TURN
```

### Flujo de secuencia al entrar, negociar P2P, cambiar AV y salir

```mermaid
sequenceDiagram
    autonumber
    actor A as Participante A (ya en sala)
    participant RT as backend-realtime (Socket.IO)
    actor B as Participante B (entra después)

    B->>RT: room:join { roomId }
    RT-->>B: ACK { ok: true, members, participants (con audio/video), iceServers }
    RT-->>A: presence:joined { roomId, uid: B, participant }

    Note over A,B: El recién llegado (B) inicia ofertas hacia cada participante previo
    B->>RT: webrtc:offer { roomId, to: A, sdp }
    RT-->>A: webrtc:offer { roomId, from: B, sdp }

    A->>RT: webrtc:answer { roomId, to: B, sdp }
    RT-->>B: webrtc:answer { roomId, from: A, sdp }

    loop Trickle ICE (en paralelo durante la negociación)
        B->>RT: webrtc:ice-candidate { roomId, to: A, candidate }
        RT-->>A: webrtc:ice-candidate { roomId, from: B, candidate }
        A->>RT: webrtc:ice-candidate { roomId, to: B, candidate }
        RT-->>B: webrtc:ice-candidate { roomId, from: A, candidate }
    end

    Note over A,B: Conexión P2P de audio/video establecida

    B->>RT: media:state { roomId, audioEnabled: false, videoEnabled: true }
    RT-->>B: ACK { ok: true, media: { uid: B, audioEnabled: false, videoEnabled: true } }
    RT-->>A: media:updated { roomId, uid: B, audioEnabled: false, videoEnabled: true }

    B->>RT: room:leave { roomId } (o disconnect)
    RT-->>A: presence:left { roomId, uid: B }
    Note over A: A cierra RTCPeerConnection de B y retira su video
```

---

## 2. Ejemplo base de conexión e integración en el cliente

```js
import { io } from "socket.io-client";

const socket = io(import.meta.env.VITE_REALTIME_URL, {
  auth: async (callback) => {
    const token = await user.getIdToken();
    callback({ token });
  },
});

// Conservar el roomId mientras el usuario permanezca en la sala.
// Registrar los listeners una sola vez y retirarlos al desmontar la pantalla.
socket.on("connect", async () => {
  try {
    const ack = await socket.timeout(8000).emitWithAck("room:join", { roomId });
    if (!ack.ok) {
      return ack.code === "ROOM_NOT_FOUND" ? volverAlPanel() : mostrarError(ack.code);
    }

    // Sprint 3: ack.members (string[])
    // Sprint 4: ack.participants (perfiles + estado AV inicial) y ack.iceServers (STUN/TURN)
    actualizarParticipantes(ack.participants ?? ack.members);
    configurarIceServers(ack.iceServers);
    await sincronizarHistorial(roomId); // GET /api/rooms/:id/messages
  } catch {
    mostrarError("No se pudo sincronizar. Reintenta.");
  }
});

socket.on("room:deleted", ({ roomId: id }) => {
  if (id === roomId) {
    cerrarTodasLasConexionesWebRTC();
    avisar("El anfitrión eliminó la sala.");
    volverAlPanel();
  }
});

socket.on("disconnect", (reason) => {
  if (reason === "io server disconnect" && user) {
    socket.connect(); // auth vuelve a pedir un token vigente
  }
});
```

> **Regla de cierre limpio:** al recibir `presence:left`, `room:deleted`, salir con `room:leave` o desmontar el componente de la sala, el cliente debe ejecutar `peerConnection.close()` sobre el par correspondiente y detener los `MediaStreamTrack` locales (`track.stop()`).

---

## 3. Eventos Cliente → Servidor (con ACK obligatorio)

Estos eventos requieren callback de ACK (`socket.timeout(8000).emitWithAck(...)`).

| Evento | Payload enviado | ACK de éxito | Descripción |
|---|---|---|---|
| `room:join` | `{ roomId }` | `{ ok: true, roomId, members, participants, iceServers }` | Verifica cuenta activa y existencia de la sala en Firestore. Cambiar de sala abandona la anterior; un ID inválido conserva la membresía actual. |
| `room:leave` | `{ roomId }` | `{ ok: true }` | Sale de la sala actual, detiene el listener de cambios de Firestore y limpia estado AV si es la última pestaña del usuario. |
| `message:send` | `{ roomId, text }` | `{ ok: true, message }` | Valida pertenencia y longitud (`1..2000` chars tras `trim()`). Persiste en Firestore antes de responder ACK y difundir `message:new`. |
| `media:state` | `{ roomId, audioEnabled, videoEnabled }` | `{ ok: true, media: { uid, audioEnabled, videoEnabled } }` | Actualiza el estado de micrófono y cámara del usuario en la sala (para quien ya está conectado y para quienes entren después). |

### Estructura de `participants` e `iceServers` en `room:join`

```json
{
  "ok": true,
  "roomId": "AbCdEfGhIjKlMnOpQrSt",
  "members": ["uid_ana", "uid_luis"],
  "participants": [
    {
      "uid": "uid_ana",
      "username": "ana_23",
      "displayName": "Ana María Gómez",
      "avatarUrl": "https://...",
      "audioEnabled": true,
      "videoEnabled": true
    },
    {
      "uid": "uid_luis",
      "username": "luis_m",
      "displayName": "Luis Martínez",
      "avatarUrl": null,
      "audioEnabled": false,
      "videoEnabled": true
    }
  ],
  "iceServers": [
    { "urls": "stun:free.expressturn.com:3478" },
    {
      "urls": [
        "turn:free.expressturn.com:3478",
        "turn:free.expressturn.com:80",
        "turn:free.expressturn.com:443"
      ],
      "username": "<desde variable TURN_USERNAME>",
      "credential": "<desde variable TURN_CREDENTIAL>"
    }
  ]
}
```

### Códigos de error en ACK (`{ ok: false, code }`)

* `INVALID_ROOM_ID`: `roomId` no tiene exactamente 20 caracteres alfanuméricos.
* `ROOM_NOT_FOUND`: la sala no existe o está en eliminación (`deleting: true`).
* `ACCOUNT_INACTIVE`: usuario sin perfil en Firestore o en proceso de eliminación.
* `NOT_IN_ROOM`: el socket intentó enviar mensaje, estado o salir de una sala a la que no pertenece.
* `INVALID_TEXT`: mensaje vacío o mayor a 2000 caracteres tras recortar espacios.
* `INVALID_MEDIA_STATE`: `audioEnabled` o `videoEnabled` no son booleanos.
* `DISCONNECTED`: el socket se desconectó mientras ingresaba a la sala.
* `INTERNAL_ERROR`: fallo inesperado del servidor.

*(Nota: un timeout del cliente en `message:send` no confirma si el mensaje se guardó en Firestore; el reenvío no es idempotente).*

---

## 4. Eventos de Señalización WebRTC Cliente → Servidor → Par destino

La señalización es **dirigida par a par (`to`)** dentro de la misma sala. El servidor **nunca** confía en un `from` enviado por el cliente: siempre asigna `from = socket.data.uid` desde el token verificado y verifica que ambos participantes estén activos en `room:${roomId}`.

| Cliente → Servidor | Payload cliente | Servidor → Par (`to`) | Payload entregado al par |
|---|---|---|---|
| `webrtc:offer` | `{ roomId, to, sdp }` | `webrtc:offer` | `{ roomId, from, sdp }` |
| `webrtc:answer` | `{ roomId, to, sdp }` | `webrtc:answer` | `{ roomId, from, sdp }` |
| `webrtc:ice-candidate` | `{ roomId, to, candidate }` | `webrtc:ice-candidate` | `{ roomId, from, candidate }` |

* **`sdp`**: objeto `RTCSessionDescriptionInit` (`{ type: "offer" | "answer", sdp: string }`), tamaño máximo de mensaje Socket.IO configurado en `64 KB` (`65536` bytes).
* **`candidate`**: objeto `RTCIceCandidateInit` (`{ candidate: string, sdpMid?, sdpMLineIndex?, usernameFragment? }`).
* **Soporte multipestaña:** si el usuario `to` tiene más de una pestaña en la sala, el servidor reenvía al conjunto de sockets de ese `to` dentro de `room:${roomId}`.
* **Errores de señalización (`webrtc:error` → solo al emisor):** si la sala no coincide, el `to` es inválido o el destinatario ya no está en la sala, el servidor responde `{ event, code, to? }` con códigos: `INVALID_ROOM_ID`, `NOT_IN_ROOM`, `INVALID_TARGET`, `PEER_NOT_IN_ROOM`, `INVALID_SIGNAL_PAYLOAD`.

---

## 5. Eventos Servidor → Participantes de la sala

| Evento | Payload | Destinatarios y momento |
|---|---|---|
| `presence:joined` | `{ roomId, uid, participant }` | A los demás sockets de la sala en la **primera** conexión de ese `uid`. Incluye perfil y estado AV inicial (`audioEnabled`, `videoEnabled`). |
| `presence:left` | `{ roomId, uid }` | A los demás sockets de la sala al ejecutar `room:leave`, cambiar de sala o desconectarse la **última** pestaña de ese `uid`. El receptor debe cerrar su `RTCPeerConnection` con ese `uid`. |
| `media:updated` | `{ roomId, uid, audioEnabled, videoEnabled }` | A los demás sockets de la sala cuando el participante cambia su micrófono o cámara mediante `media:state`. |
| `message:new` | `{ id, roomId, authorId, authorName, text, createdAt }` | A los demás sockets de la sala tras confirmar escritura en Firestore (el autor lo recibe en el ACK de `message:send`). `createdAt` en ISO 8601. |
| `room:updated` | `{ roomId, name }` | A cada socket de la sala al iniciar la escucha y cuando cambia el nombre de la sala. |
| `room:deleted` | `{ roomId }` | A todos los conectados a esa sala (incluido el anfitrión) cuando la sala se marca en eliminación o desaparece; el servidor los expulsa de la sala. |

---

## 6. Endpoints REST relacionados (API principal)

Enviar `Authorization: Bearer <Firebase ID token>` a `https://backend-api-grupo3.onrender.com`:

* **Salas (`US-06`, `US-07`, `US-08`):**
  * `GET /api/rooms/:id` → `{ success, room }`; comparar `room.ownerId` con el UID actual.
  * `PATCH /api/rooms/:id` con `{ name }` y `DELETE /api/rooms/:id` → `204` sin cuerpo (`403 HOST_REQUIRED` si no es anfitrión, `400 INVALID_ROOM_ID`, `404 ROOM_NOT_FOUND`, `401` sin sesión).
* **Historial (`US-11`):**
  * `GET /api/rooms/:id/messages?limit=50` → `{ success, messages, nextBefore }` (ordenadas de antigua a reciente; paginar con `&before=<nextBefore>` hasta `null`).
* **Configuración STUN/TURN (`TS-03`):**
  * `GET /api/webrtc/ice-servers` → `{ success: true, iceServers }` (`401 AUTH_REQUIRED` / `INVALID_TOKEN` sin sesión). Permite consultar los servidores ICE también desde REST sin exponer credenciales TURN en el repositorio ni en el código del frontend. Documentado en **Swagger v1.4.0** (`https://backend-api-grupo3.onrender.com/api-docs/`).

---

## 7. Comprobación en producción (Sprint 4 · S4-C06 y S4-C07)

1. Verificar salud de ambos servicios en Render:
   * `GET https://backend-api-grupo3.onrender.com/api/health` → `200 OK`
   * `GET https://backend-api-grupo3.onrender.com/api-docs/` → Swagger UI v`1.4.0` con tag **WebRTC**
   * `GET https://salon-backend-realtime-indl.onrender.com/health` → `{"status":"ok","iceServersConfigured":2}`
2. Conectar **4 participantes en producción** desde redes distintas (por ejemplo, Wi-Fi + datos móviles) a la misma sala.
3. Confirmar en los logs en tiempo real de `salon-backend-realtime` en Render:
   * Registro de `[socket] conectado`, `[room] join`, `[webrtc] offer`, `[webrtc] answer`, `[webrtc] ice-candidate`, `[media] state` y `[room] leave` / `[socket] desconectado`.
4. Confirmar que al salir uno de los participantes se emite `presence:left`, se cierran las conexiones P2P asociadas y los demás lo dejan de ver sin afectar el resto de la llamada ni los mensajes del chat en otras salas.