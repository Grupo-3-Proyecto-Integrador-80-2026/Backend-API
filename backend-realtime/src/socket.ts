import { Server as HttpServer } from "node:http";
import { Server } from "socket.io";

export function createSocketServer(
  http: HttpServer,
  origin: string,
  verify: (token: string) => Promise<{ uid: string; exp: number }>
) {
  const io = new Server(http, {
    cors: { origin },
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

  io.on("connection", (socket) => {
    console.log(`[socket] conectado uid=${socket.data.uid} socket=${socket.id}`);
    const ttl = Math.max(0, socket.data.expiresAt - Date.now());
    const timer = setTimeout(() => {
      console.log(`[socket] token expirado uid=${socket.data.uid} socket=${socket.id}`);
      socket.disconnect(true);
    }, ttl);

    socket.once("disconnect", (reason) => {
      clearTimeout(timer);
      console.log(`[socket] desconectado uid=${socket.data.uid} socket=${socket.id} motivo=${reason}`);
    });
  });

  return io;
}