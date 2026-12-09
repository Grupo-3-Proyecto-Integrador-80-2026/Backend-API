# Backend de tiempo real

Servicio Node.js/TypeScript independiente de la API REST. Usa Socket.IO 4 y el mismo proyecto Firebase que la API.

Consultar el [contrato de eventos, respuestas y errores](../docs/eventos-socket.md).

**Desarrollo:** desde esta carpeta, `npm ci`, `npm test`, `npm run build` y `npm start`. Para arrancar, exporta `GOOGLE_APPLICATION_CREDENTIALS` (ruta al JSON de Firebase Admin) y `FRONTEND_ORIGIN` (uno o varios orígenes separados por comas; `*` vale por un fragmento de subdominio, por ejemplo `https://miniproyecto-2-inky.vercel.app,https://miniproyecto-2-*-<equipo>.vercel.app` para aceptar también las vistas previas de Vercel). `PORT` vale 3001 por defecto. `GET /health` comprueba que el proceso HTTP está disponible e informa las conexiones activas (`connections`) y el tiempo encendido (`uptimeSeconds`).

**Sistema completo:** desde la raíz de Backend-API, configura `.env` según `.env.example`, coloca la clave en `credentials/serviceAccountKey.json` y ejecuta `docker compose up --build`. Se espera el repositorio frontend como directorio hermano, con el nombre indicado en el Compose. Frontend: `http://localhost:8080`; API: `http://localhost:3000`; Socket.IO: `http://localhost:3001`.

**Render:** quien administra el despliegue importa el Blueprint `render.yaml` del repositorio, configura `FRONTEND_ORIGIN` con el origen HTTPS de Vercel y añade un *Secret File* llamado `serviceAccountKey.json` con la credencial del proyecto. Redesplegar después de agregar el secreto. Render asigna `PORT` y termina TLS. Mantener una sola instancia: la presencia y el adaptador de salas residen en memoria.
