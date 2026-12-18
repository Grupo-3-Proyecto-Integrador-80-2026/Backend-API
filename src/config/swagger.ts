// src/config/swagger.ts
import path from "node:path";
import swaggerJsdoc from "swagger-jsdoc";

const REALTIME_URL = "https://salon-backend-realtime-indl.onrender.com";
const EVENTS_DOC = "https://github.com/Grupo-3-Proyecto-Integrador-80-2026/Backend-API/blob/main/docs/eventos-socket.md";

const errorExample = (code: string, message: string) => ({
  "application/json": {
    schema: { $ref: "#/components/schemas/Error" },
    example: { success: false, code, message }
  }
});

const options: swaggerJsdoc.Options = {
  definition: {
    openapi: "3.0.0",
    info: {
      title: "API · Salón de Estudio Colaborativo",
      version: "1.5.0",
      description: [
        "API REST del Salón de Estudio Colaborativo (Proyecto Integrador I, Grupo 3).",
        "",
        "**Autenticación:** el frontend inicia sesión con Firebase Authentication (correo o Google) y envía el",
        "ID token en el encabezado `Authorization: Bearer <token>`. Las rutas privadas responden 401 sin un token válido.",
        "",
        "**Tiempo real y WebRTC (TS-02, TS-03, US-13, US-14):** la señalización P2P (ofertas y respuestas SDP, candidatos ICE),",
        "la presencia, el chat, el estado de micrófono y cámara, quién presenta la pantalla y la renovación del token se ejecutan en el",
        `servicio Socket.IO independiente (${REALTIME_URL}). Ver la etiqueta **Tiempo real** y el contrato completo en \`docs/eventos-socket.md\`.`,
        "",
        "| Categoría | Eventos | Para qué |",
        "|---|---|---|",
        "| Presencia | `room:join` / `room:leave` → `presence:joined` / `presence:left` | Entrar y salir de una sala; una sola presencia por usuario aunque tenga varias pestañas. `room:join` devuelve `members`, `participants`, `presenterUid` e `iceServers`. |",
        "| Chat | `message:send` → `message:new` | Enviar y recibir mensajes en vivo; el ACK devuelve el mensaje guardado en Firestore y el autor no se duplica. El historial se pagina con `GET /api/rooms/{id}/messages`. |",
        "| Video y señalización | `webrtc:offer` / `webrtc:answer` / `webrtc:ice-candidate` | Negociación WebRTC P2P entre participantes de la misma sala; el servidor retransmite y deriva `from` del token. |",
        "| Estados | `media:state` → `media:updated`; `screen:start` / `screen:stop` → `screen:started` / `screen:stopped`; `auth:expiring` → `auth:renew` | Micrófono y cámara (US-13), pantalla compartida (US-14) y renovación del token sin cortar la llamada (S5-C07). |",
        "",
        "Todos los eventos cliente → servidor requieren ACK y responden `{ ok: true, ... }` o `{ ok: false, code }`. Los payloads, códigos de error y diagramas de secuencia están en `docs/eventos-socket.md`.",
        "",
        "**Errores:** todas las respuestas de error tienen `success: false`, un `code` estable para el frontend y un",
        "`message` en español listo para mostrar. Los errores de validación incluyen `errors` con el campo y cómo corregirlo."
      ].join("\n")
    },
    servers: [
      {
        url: "/",
        description: "Servidor actual (Producción / Local)",
      },
      {
        url: "http://localhost:3000",
        description: "Servidor local de desarrollo",
      },
    ],
    tags: [
      { name: "Authentication", description: "Creación de cuentas y verificación de sesión (TS-01)" },
      { name: "Users", description: "Perfiles de usuario guardados en Firestore (TS-01)" },
      { name: "Salas", description: "Gestión de salas e historial de chat (TS-02, US-06 a US-11)" },
      { name: "WebRTC", description: "Configuración de servidores STUN/TURN para conexión P2P (TS-03, US-12)" },
      { name: "Firebase", description: "Base técnica: conexión con Firestore (TS-00)" },
      { name: "Health", description: "Estado del servidor" },
      {
        name: "Tiempo real",
        description: "Servicio Socket.IO separado de la API: salas, presencia, chat, señalización WebRTC, estados de micrófono y cámara, pantalla compartida y renovación del token (US-13, US-14). Los eventos no son REST; su contrato está en el documento enlazado.",
        externalDocs: { description: "Contrato de eventos Socket.IO y WebRTC", url: EVENTS_DOC }
      }
    ],
    paths: {
      "/health": {
        servers: [{ url: REALTIME_URL, description: "Servicio de tiempo real en Render" }],
        get: {
          tags: ["Tiempo real"],
          summary: "Estado del servicio de tiempo real",
          description: "Sin token. Sirve para despertar el servicio antes de una sesión y para comprobar cuántas conexiones hay durante la prueba de estabilidad de 4 participantes (S5-C07).",
          responses: {
            "200": {
              description: "Servicio disponible",
              content: { "application/json": { schema: { $ref: "#/components/schemas/RealtimeHealth" } } }
            }
          }
        }
      }
    },
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          bearerFormat: "JWT",
          description: "Ingresa el Firebase ID Token del usuario.",
        },
      },
      schemas: {
        RealtimeHealth: {
          type: "object",
          properties: {
            status: { type: "string", example: "ok" },
            iceServersConfigured: { type: "integer", description: "Servidores STUN/TURN cargados desde variables de entorno.", example: 2 },
            connections: { type: "integer", description: "Sockets conectados en este momento.", example: 4 },
            uptimeSeconds: { type: "integer", description: "Segundos desde que arrancó el proceso.", example: 640 }
          }
        },
        IceServer: {
          type: "object",
          required: ["urls"],
          properties: {
            urls: {
              oneOf: [
                { type: "string", example: "stun:free.expressturn.com:3478" },
                { type: "array", items: { type: "string" } }
              ]
            },
            username: { type: "string", example: "turn_user" },
            credential: { type: "string", example: "********" }
          }
        },
        IceServersResponse: {
          type: "object",
          properties: {
            success: { type: "boolean", example: true },
            iceServers: {
              type: "array",
              items: { $ref: "#/components/schemas/IceServer" }
            }
          }
        },
        UserProfile: {
          type: "object",
          properties: {
            id: { type: "string", description: "UID de Firebase Authentication", example: "Xb3kP9mQ2rT7vW1yZ4aC6dE8fG0h" },
            firstName: { type: "string", example: "Ana María" },
            lastName: { type: "string", example: "Gómez Ruiz" },
            username: { type: "string", example: "ana_23" },
            email: { type: "string", format: "email", example: "ana.gomez@correounivalle.edu.co" },
            avatarUrl: { type: "string", format: "uri", nullable: true, example: "https://api.dicebear.com/9.x/thumbs/svg?seed=ana" },
            provider: { type: "string", enum: ["password", "google.com"], example: "password" },
            role: { type: "string", enum: ["student", "teacher", "admin"], example: "student" },
            createdAt: { type: "string", format: "date-time", nullable: true },
            updatedAt: { type: "string", format: "date-time", nullable: true }
          }
        },
        UserResponse: {
          type: "object",
          properties: {
            success: { type: "boolean", example: true },
            user: { $ref: "#/components/schemas/UserProfile" }
          }
        },
        RegisterRequest: {
          type: "object",
          required: ["firstName", "lastName", "username", "email", "password", "avatarUrl"],
          properties: {
            firstName: { type: "string", maxLength: 50, description: "Letras, espacios, guiones y apóstrofos.", example: "Ana María" },
            lastName: { type: "string", maxLength: 50, description: "Letras, espacios, guiones y apóstrofos.", example: "Gómez Ruiz" },
            username: { type: "string", minLength: 3, maxLength: 20, pattern: "^[A-Za-z0-9_]+$", description: "Único sin distinguir mayúsculas.", example: "ana_23" },
            email: { type: "string", format: "email", example: "ana.gomez@correounivalle.edu.co" },
            password: { type: "string", format: "password", minLength: 8, maxLength: 128, description: "Al menos una letra y un número.", example: "Estudio2026" },
            avatarUrl: { type: "string", format: "uri", description: "Dirección https de la imagen del avatar.", example: "https://api.dicebear.com/9.x/thumbs/svg?seed=ana" }
          }
        },
        CompleteProfileRequest: {
          type: "object",
          required: ["username"],
          properties: {
            username: { type: "string", minLength: 3, maxLength: 20, pattern: "^[A-Za-z0-9_]+$", example: "ana_23" },
            firstName: { type: "string", maxLength: 50, description: "Opcional; por defecto, el nombre de Google.", example: "Ana María" },
            lastName: { type: "string", maxLength: 50, description: "Opcional; por defecto, el apellido de Google.", example: "Gómez Ruiz" },
            avatarUrl: { type: "string", format: "uri", description: "Opcional; por defecto, la foto de Google." }
          }
        },
        UpdateProfileRequest: {
          type: "object",
          minProperties: 1,
          additionalProperties: false,
          description: "Edición parcial; no se permiten id, role ni provider.",
          properties: {
            firstName: { type: "string", minLength: 1, maxLength: 50, example: "Ana María" },
            lastName: { type: "string", minLength: 1, maxLength: 50, example: "Gómez Ruiz" },
            username: { type: "string", minLength: 3, maxLength: 20, pattern: "^[A-Za-z0-9_]+$", example: "ana_24" },
            email: { type: "string", format: "email", maxLength: 254, description: "Correo institucional terminado en .edu.co", example: "ana@univalle.edu.co" },
            avatarUrl: { type: "string", format: "uri", nullable: true, description: "Dirección https o null para quitar el avatar." }
          }
        },
        UsernameAvailability: {
          type: "object",
          properties: {
            success: { type: "boolean", example: true },
            username: { type: "string", example: "ana_23" },
            available: { type: "boolean", example: false }
          }
        },
        FieldError: {
          type: "object",
          properties: {
            field: { type: "string", example: "password" },
            message: { type: "string", example: "Tu contraseña debe tener al menos 8 caracteres." }
          }
        },
        Error: {
          type: "object",
          properties: {
            success: { type: "boolean", example: false },
            code: { type: "string", example: "VALIDATION_ERROR" },
            message: { type: "string", example: "Revisa los datos marcados e intenta de nuevo." },
            errors: { type: "array", items: { $ref: "#/components/schemas/FieldError" } }
          }
        }
      },
      responses: {
        ValidationError: {
          description: "Datos inválidos (`VALIDATION_ERROR`) o JSON mal formado (`INVALID_JSON`). Cada error indica el campo y cómo corregirlo.",
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/Error" },
              example: {
                success: false,
                code: "VALIDATION_ERROR",
                message: "Revisa los datos marcados e intenta de nuevo.",
                errors: [
                  { field: "email", message: "Escribe un correo válido, por ejemplo nombre@correo.com." },
                  { field: "password", message: "Tu contraseña debe incluir al menos un número." }
                ]
              }
            }
          }
        },
        Unauthorized: {
          description: "Sin token (`AUTH_REQUIRED`) o token inválido, expirado, revocado o de una cuenta eliminada/deshabilitada (`INVALID_TOKEN`).",
          content: errorExample("AUTH_REQUIRED", "Debes iniciar sesión para continuar.")
        },
        InternalError: {
          description: "Error inesperado del servidor.",
          content: errorExample("INTERNAL_ERROR", "Ocurrió un error inesperado. Intenta de nuevo en unos minutos.")
        }
      }
    },
  },
  // Ruta relativa a este archivo: en desarrollo lee src/routes/*.ts y en producción (Docker) dist/routes/*.js
  apis: [path.join(__dirname, "../routes/*.{ts,js}")],
};

const swaggerSpec = swaggerJsdoc(options);

export default swaggerSpec;
