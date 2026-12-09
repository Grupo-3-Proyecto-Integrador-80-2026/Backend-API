import { Server as HttpServer } from "node:http";
import { Server, Socket } from "socket.io";

type Verify = (token: string) => Promise<{ uid: string; exp: number }>;

export interface SocketServerOptions {
  /** Cuánto antes de vencer el token se avisa con auth:expiring. */
  renewNoticeMs?: number;
}

/**
 * FRONTEND_ORIGIN admite varios orígenes separados por comas. Un `*` vale por un
 * fragmento de subdominio (letras, números y guiones), para las vistas previas de Vercel:
 * `https://miniproyecto-2-inky.vercel.app,https://miniproyecto-2-*-equipo.vercel.app`.
 */
export function parseOrigins(raw: string): (origin: string | undefined) => boolean {
  const patterns = raw
    .split(",")
    .map((item) => item.trim().replace(/\/+$/, ""))
    .filter(Boolean)
    .map((item) => {
      const escaped = item.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[a-z0-9-]+");
      return new RegExp(`^${escaped}$`, "i");
    });
  if (patterns.length === 0) throw new Error("FRONTEND_ORIGIN no tiene ningún origen.");
  // Sin encabezado Origin (herramientas de prueba, healthchecks) no aplica CORS.
  return (origin) => !origin || patterns.some((pattern) => pattern.test(origin));
}

export function createSocketServer(
  http: HttpServer,
  origin: string,
  verify: Verify,
  { renewNoticeMs = 120_000 }: SocketServerOptions = {}
) {
  const allowed = parseOrigins(origin);
  const io = new Server(http, {
    cors: {
      origin: (requestOrigin, callback) => callback(null, allowed(requestOrigin)),
    },
    maxHttpBufferSize: 65536,
    pingInterval: 20000,
    pingTimeout: 15000,
  });

  io.use(async (socket, next) => {
    const token = socket.handshake.auth?.token;
    if (typeof token !== "string" || !token.trim()) return next(new Error("AUTH_REQUIRED"));
    try {
      const { uid, exp } = await verify(token);
      socket.data.uid = uid;
      socket.data.expiresAt = exp * 1000;
      next();
    } catch {
      next(new Error("INVALID_TOKEN"));
    }
  });

  io.on("connection", (socket: Socket) => {
    console.log(`[socket] conectado uid=${socket.data.uid} socket=${socket.id}`);
    let notice: NodeJS.Timeout | undefined;
    let expiry: NodeJS.Timeout | undefined;

    // El token de Firebase dura una hora. En vez de cortar la llamada al vencer, se avisa
    // antes con auth:expiring para que el cliente envíe uno nuevo con auth:renew.
    function schedule() {
      clearTimeout(notice);
      clearTimeout(expiry);
      const ttl = Math.max(0, socket.data.expiresAt - Date.now());
      notice = setTimeout(
        () => socket.emit("auth:expiring", { expiresAt: new Date(socket.data.expiresAt).toISOString() }),
        Math.max(0, ttl - renewNoticeMs)
      );
      expiry = setTimeout(() => {
        console.log(`[socket] token expirado uid=${socket.data.uid} socket=${socket.id}`);
        socket.disconnect(true);
      }, ttl);
    }
    schedule();

    socket.on("auth:renew", async (payload, ack) => {
      if (typeof ack !== "function") return;
      const token = payload?.token;
      if (typeof token !== "string" || !token.trim()) return ack({ ok: false, code: "AUTH_REQUIRED" });
      let verified: { uid: string; exp: number };
      try {
        verified = await verify(token);
      } catch {
        return ack({ ok: false, code: "INVALID_TOKEN" });
      }
      if (!socket.connected) return;
      if (verified.uid !== socket.data.uid) return ack({ ok: false, code: "TOKEN_UID_MISMATCH" });
      // Un token en caché no alarga la sesión; aceptarlo volvería a disparar auth:expiring
      // de inmediato y cliente y servidor quedarían en un ciclo.
      if (verified.exp * 1000 <= socket.data.expiresAt) return ack({ ok: false, code: "TOKEN_NOT_NEWER" });
      socket.data.expiresAt = verified.exp * 1000;
      schedule();
      console.log(`[socket] token renovado uid=${socket.data.uid} socket=${socket.id}`);
      ack({ ok: true, expiresAt: new Date(socket.data.expiresAt).toISOString() });
    });

    socket.once("disconnect", (reason) => {
      clearTimeout(notice);
      clearTimeout(expiry);
      console.log(`[socket] desconectado uid=${socket.data.uid} socket=${socket.id} motivo=${reason}`);
    });
  });

  return io;
}
