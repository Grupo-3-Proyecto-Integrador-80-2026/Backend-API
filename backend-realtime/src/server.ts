import { createServer } from "node:http";
import { initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import { createSocketServer } from "./socket";
import { registerRoomEvents } from "./events";
import { firestoreRooms } from "./store";
import { loadIceServers } from "./ice";

const origin = process.env.FRONTEND_ORIGIN;
if (!origin) throw new Error("Configura FRONTEND_ORIGIN con el origen del frontend.");

const iceServers = loadIceServers();
const app = initializeApp();

const http = createServer((req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    // Público y sin datos personales: Swagger UI lo puede consultar desde otro origen.
    res.writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
    // Conexiones activas: sirve de evidencia durante la prueba de estabilidad (S5-C07).
    res.end(
      JSON.stringify({
        status: "ok",
        iceServersConfigured: iceServers.length,
        connections: io.engine.clientsCount,
        uptimeSeconds: Math.round(process.uptime()),
      })
    );
  } else {
    res.writeHead(404).end();
  }
});

const io = createSocketServer(http, origin, (token) => getAuth(app).verifyIdToken(token, true));
registerRoomEvents(io, firestoreRooms(getFirestore(app)), iceServers);

const port = Number(process.env.PORT || 3001);
http.listen(port, "0.0.0.0", () => {
  console.log(`[realtime] Servidor escuchando en 0.0.0.0:${port} (ICE servers: ${iceServers.length})`);
});

function shutdown(signal: string) {
  console.log(`[realtime] Recibido ${signal}; cerrando conexiones activas...`);
  io.disconnectSockets(true);
  io.close(() => {
    http.close(() => {
      console.log("[realtime] Servidor cerrado limpiamente.");
      process.exit(0);
    });
  });
  setTimeout(() => process.exit(0), 5000).unref();
}

process.once("SIGTERM", () => shutdown("SIGTERM"));
process.once("SIGINT", () => shutdown("SIGINT"));