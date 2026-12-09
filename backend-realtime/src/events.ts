import { Server, Socket } from "socket.io";
import type { IceServerConfig } from "./ice";

export class EventError extends Error {
  constructor(code: string, readonly details: Record<string, unknown> = {}) {
    super(code);
  }
}

export interface Message {
  id: string;
  roomId: string;
  authorId: string;
  authorName: string;
  text: string;
  createdAt: string;
}

export interface ParticipantProfile {
  uid: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
}

export interface ParticipantState extends ParticipantProfile {
  audioEnabled: boolean;
  videoEnabled: boolean;
  screenSharing: boolean;
}

/** Por qué terminó una presentación: la detuvo quien presentaba o salió de la sala. */
export type ScreenStopReason = "stopped" | "left";

export interface SdpPayload {
  type: "offer" | "answer";
  sdp: string;
}

export interface IceCandidatePayload {
  candidate: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
  usernameFragment?: string | null;
}

export interface RoomStore {
  watch(roomId: string, changed: (name: string | null) => void, failed: () => void): () => void;
  check(roomId: string, uid: string): Promise<ParticipantProfile | void>;
  append(roomId: string, uid: string, text: string): Promise<Message>;
}

function readId(payload: any): string {
  if (typeof payload?.roomId !== "string" || !/^[A-Za-z0-9]{20}$/.test(payload.roomId.trim())) {
    throw new EventError("INVALID_ROOM_ID");
  }
  return payload.roomId.trim();
}

function readTargetUid(payload: any, selfUid: string): string {
  if (typeof payload?.to !== "string" || !payload.to.trim() || payload.to.trim().length > 128) {
    throw new EventError("INVALID_TARGET_UID");
  }
  const to = payload.to.trim();
  if (to === selfUid) throw new EventError("SELF_SIGNAL_NOT_ALLOWED");
  return to;
}

function readSdp(payload: any, expectedType: "offer" | "answer"): SdpPayload {
  const raw = payload?.sdp;
  if (
    !raw ||
    typeof raw !== "object" ||
    raw.type !== expectedType ||
    typeof raw.sdp !== "string" ||
    !raw.sdp.trim() ||
    raw.sdp.length > 32768
  ) {
    throw new EventError("INVALID_SDP");
  }
  return { type: expectedType, sdp: raw.sdp };
}

function readIceCandidate(payload: any): IceCandidatePayload {
  const raw = payload?.candidate;
  if (!raw || typeof raw !== "object" || typeof raw.candidate !== "string" || raw.candidate.length > 2048) {
    throw new EventError("INVALID_ICE_CANDIDATE");
  }
  if (raw.sdpMid !== undefined && raw.sdpMid !== null && typeof raw.sdpMid !== "string") {
    throw new EventError("INVALID_ICE_CANDIDATE");
  }
  if (
    raw.sdpMLineIndex !== undefined &&
    raw.sdpMLineIndex !== null &&
    (typeof raw.sdpMLineIndex !== "number" || !Number.isInteger(raw.sdpMLineIndex) || raw.sdpMLineIndex < 0)
  ) {
    throw new EventError("INVALID_ICE_CANDIDATE");
  }
  return {
    candidate: raw.candidate,
    ...(raw.sdpMid !== undefined && { sdpMid: raw.sdpMid }),
    ...(raw.sdpMLineIndex !== undefined && { sdpMLineIndex: raw.sdpMLineIndex }),
    ...(typeof raw.usernameFragment === "string" && { usernameFragment: raw.usernameFragment }),
  };
}

function readMediaState(payload: any): { audioEnabled?: boolean; videoEnabled?: boolean } {
  const hasAudio = typeof payload?.audioEnabled === "boolean";
  const hasVideo = typeof payload?.videoEnabled === "boolean";
  if (!hasAudio && !hasVideo) {
    throw new EventError("INVALID_MEDIA_STATE");
  }
  return {
    ...(hasAudio && { audioEnabled: payload.audioEnabled }),
    ...(hasVideo && { videoEnabled: payload.videoEnabled }),
  };
}

export function registerRoomEvents(
  io: Server,
  store: RoomStore,
  iceServers: IceServerConfig[] = []
) {
  // Estado efímero de participantes conectados por sala (instancia única).
  const roomParticipants = new Map<string, Map<string, ParticipantState>>();
  // Una sola persona presenta a la vez por sala. Se guarda el socket que presenta:
  // si el usuario tiene otra pestaña abierta, cerrar la que presenta termina la presentación.
  const roomPresenters = new Map<string, { uid: string; socketId: string }>();

  function presenterOf(roomId: string): string | null {
    return roomPresenters.get(roomId)?.uid ?? null;
  }

  function stopPresenting(socket: Socket, roomId: string, reason: ScreenStopReason) {
    const presenter = roomPresenters.get(roomId);
    if (!presenter || presenter.socketId !== socket.id) return;
    roomPresenters.delete(roomId);
    const participant = roomParticipants.get(roomId)?.get(presenter.uid);
    if (participant) participant.screenSharing = false;
    socket.to(`room:${roomId}`).emit("screen:stopped", { roomId, uid: presenter.uid, reason });
    console.log(`[screen] stop room=${roomId} uid=${presenter.uid} reason=${reason}`);
  }

  // Adaptador de una instancia: agrupar sockets por UID evita anunciar dos veces
  // al estudiante que abre la misma sala en varias pestañas.
  function members(channel: string): Set<string> {
    return new Set(
      Array.from(
        io.sockets.adapter.rooms.get(channel) ?? [],
        (id) => io.sockets.sockets.get(id)!.data.uid as string
      )
    );
  }

  function targetSockets(channel: string, targetUid: string): Socket[] {
    const sockets: Socket[] = [];
    for (const id of io.sockets.adapter.rooms.get(channel) ?? []) {
      const target = io.sockets.sockets.get(id);
      if (target && target.data.uid === targetUid) sockets.push(target);
    }
    if (sockets.length === 0) throw new EventError("PEER_NOT_IN_ROOM");
    return sockets;
  }

  io.on("connection", (socket: Socket) => {
    const uid: string = socket.data.uid;
    let current: string | undefined;
    let stopWatch: (() => void) | undefined;

    function leave() {
      if (!current) return;
      const roomId = current;
      current = undefined;
      stopWatch?.();
      stopWatch = undefined;
      const channel = `room:${roomId}`;
      // Antes de presence:left, para que los demás quiten la pantalla compartida primero.
      stopPresenting(socket, roomId, "left");
      socket.leave(channel);
      if (!members(channel).has(uid)) {
        const roomMap = roomParticipants.get(roomId);
        roomMap?.delete(uid);
        if (roomMap && roomMap.size === 0) roomParticipants.delete(roomId);
        io.to(channel).emit("presence:left", { roomId, uid });
        console.log(`[room] leave room=${roomId} uid=${uid}`);
      }
    }

    function handle(event: string, action: (payload: any) => Promise<object>) {
      socket.on(event, async (payload, ack) => {
        if (typeof ack !== "function") return;
        try {
          ack({ ok: true, ...(await action(payload)) });
        } catch (error) {
          if (!(error instanceof EventError)) console.error("Fallo en evento", event, error);
          ack(
            error instanceof EventError
              ? { ok: false, code: error.message, ...error.details }
              : { ok: false, code: "INTERNAL_ERROR" }
          );
        }
      });
    }

    handle("room:join", async (payload) => {
      const roomId = readId(payload);
      const checked = await store.check(roomId, uid);
      if (!socket.connected) throw new EventError("DISCONNECTED");

      const channel = `room:${roomId}`;
      const profile: ParticipantProfile = checked ?? {
        uid,
        username: uid,
        displayName: uid,
        avatarUrl: null,
      };

      if (current !== roomId) {
        leave();
        const alreadyPresent = members(channel).has(uid);
        socket.join(channel);
        current = roomId;

        let roomMap = roomParticipants.get(roomId);
        if (!roomMap) {
          roomMap = new Map();
          roomParticipants.set(roomId, roomMap);
        }

        const previous = roomMap.get(uid);
        const audioEnabled =
          typeof payload?.audioEnabled === "boolean"
            ? payload.audioEnabled
            : (previous?.audioEnabled ?? false);
        const videoEnabled =
          typeof payload?.videoEnabled === "boolean"
            ? payload.videoEnabled
            : (previous?.videoEnabled ?? false);

        const participant: ParticipantState = {
          ...profile,
          audioEnabled,
          videoEnabled,
          screenSharing: presenterOf(roomId) === uid,
        };
        roomMap.set(uid, participant);

        stopWatch = store.watch(
          roomId,
          (name) => {
            if (current !== roomId) return;
            if (name !== null) socket.emit("room:updated", { roomId, name });
            else {
              socket.emit("room:deleted", { roomId });
              leave();
            }
          },
          () => {
            if (current === roomId) socket.conn.close(); // El cliente se reconecta y revalida.
          }
        );

        if (!alreadyPresent) {
          socket.to(channel).emit("presence:joined", { roomId, uid, participant });
          console.log(`[room] join room=${roomId} uid=${uid} total=${roomMap.size}`);
        }
      }

      const participants = Array.from(roomParticipants.get(roomId)?.values() ?? []);
      return {
        roomId,
        members: [...members(channel)],
        participants,
        presenterUid: presenterOf(roomId),
        iceServers,
      };
    });

    handle("room:leave", async (payload) => {
      if (readId(payload) !== current) throw new EventError("NOT_IN_ROOM");
      leave();
      return {};
    });

    handle("message:send", async (payload) => {
      const roomId = readId(payload);
      if (current !== roomId) throw new EventError("NOT_IN_ROOM");
      const text = typeof payload.text === "string" ? payload.text.trim() : "";
      if (!text || text.length > 2000) throw new EventError("INVALID_TEXT");
      const message = await store.append(roomId, uid, text);
      socket.to(`room:${roomId}`).emit("message:new", message);
      return { message };
    });

    handle("media:state", async (payload) => {
      const roomId = readId(payload);
      if (current !== roomId) throw new EventError("NOT_IN_ROOM");
      const changes = readMediaState(payload);
      const roomMap = roomParticipants.get(roomId);
      const participant = roomMap?.get(uid);
      if (!participant) throw new EventError("NOT_IN_ROOM");

      const updated: ParticipantState = {
        ...participant,
        ...changes,
      };
      roomMap!.set(uid, updated);

      // Repetir el mismo estado (doble clic, reintento tras un timeout) no se difunde otra vez.
      if (
        updated.audioEnabled !== participant.audioEnabled ||
        updated.videoEnabled !== participant.videoEnabled
      ) {
        socket.to(`room:${roomId}`).emit("media:updated", {
          roomId,
          uid,
          audioEnabled: updated.audioEnabled,
          videoEnabled: updated.videoEnabled,
        });
        console.log(
          `[media] state room=${roomId} uid=${uid} audio=${updated.audioEnabled} video=${updated.videoEnabled}`
        );
      }
      return {
        roomId,
        uid,
        audioEnabled: updated.audioEnabled,
        videoEnabled: updated.videoEnabled,
      };
    });

    // US-14: el video se reemplaza en el navegador (RTCRtpSender.replaceTrack), sin renegociar.
    // El servidor solo sabe quién presenta, para que todos, incluido quien entra tarde, lo vean.
    handle("screen:start", async (payload) => {
      const roomId = readId(payload);
      if (current !== roomId) throw new EventError("NOT_IN_ROOM");
      const participant = roomParticipants.get(roomId)?.get(uid);
      if (!participant) throw new EventError("NOT_IN_ROOM");

      const presenter = roomPresenters.get(roomId);
      if (presenter?.socketId === socket.id) return { roomId, presenterUid: uid };
      if (presenter) throw new EventError("SCREEN_SHARE_BUSY", { presenterUid: presenter.uid });

      roomPresenters.set(roomId, { uid, socketId: socket.id });
      participant.screenSharing = true;
      socket.to(`room:${roomId}`).emit("screen:started", { roomId, uid });
      console.log(`[screen] start room=${roomId} uid=${uid}`);
      return { roomId, presenterUid: uid };
    });

    handle("screen:stop", async (payload) => {
      const roomId = readId(payload);
      if (current !== roomId) throw new EventError("NOT_IN_ROOM");
      // Detener dos veces (botón de la app y luego el del navegador) no es un error.
      if (roomPresenters.get(roomId)?.socketId === socket.id) stopPresenting(socket, roomId, "stopped");
      return { roomId, presenterUid: presenterOf(roomId) };
    });

    handle("webrtc:offer", async (payload) => {
      const roomId = readId(payload);
      if (current !== roomId) throw new EventError("NOT_IN_ROOM");
      const to = readTargetUid(payload, uid);
      const sdp = readSdp(payload, "offer");
      const targets = targetSockets(`room:${roomId}`, to);

      for (const target of targets) {
        target.emit("webrtc:offer", { roomId, from: uid, fromSocketId: socket.id, sdp });
      }
      console.log(`[webrtc] offer room=${roomId} from=${uid} to=${to}`);
      return {};
    });

    handle("webrtc:answer", async (payload) => {
      const roomId = readId(payload);
      if (current !== roomId) throw new EventError("NOT_IN_ROOM");
      const to = readTargetUid(payload, uid);
      const sdp = readSdp(payload, "answer");
      const targets = targetSockets(`room:${roomId}`, to);

      for (const target of targets) {
        target.emit("webrtc:answer", { roomId, from: uid, fromSocketId: socket.id, sdp });
      }
      console.log(`[webrtc] answer room=${roomId} from=${uid} to=${to}`);
      return {};
    });

    handle("webrtc:ice-candidate", async (payload) => {
      const roomId = readId(payload);
      if (current !== roomId) throw new EventError("NOT_IN_ROOM");
      const to = readTargetUid(payload, uid);
      const candidate = readIceCandidate(payload);
      const targets = targetSockets(`room:${roomId}`, to);

      for (const target of targets) {
        target.emit("webrtc:ice-candidate", {
          roomId,
          from: uid,
          fromSocketId: socket.id,
          candidate,
        });
      }
      console.log(`[webrtc] ice-candidate room=${roomId} from=${uid} to=${to}`);
      return {};
    });

    socket.on("disconnecting", leave);
  });
}