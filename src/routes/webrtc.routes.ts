import { Router } from "express";
import { verifyFirebaseToken } from "../middlewares/auth.middleware";
import { loadIceServers } from "../config/ice";

const router = Router();

/**
 * @openapi
 * /api/webrtc/ice-servers:
 *   get:
 *     tags: [WebRTC]
 *     summary: Obtener servidores STUN/TURN para conexión WebRTC P2P (TS-03)
 *     description: |
 *       Devuelve la configuración de servidores ICE (STUN y TURN) leída desde las variables de entorno
 *       del servidor. Requiere sesión autenticada para no exponer credenciales TURN públicamente.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       '200':
 *         description: Lista de servidores ICE configurados.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/IceServersResponse'
 *       '401':
 *         $ref: '#/components/responses/Unauthorized'
 *       '500':
 *         $ref: '#/components/responses/InternalError'
 */
router.get("/ice-servers", verifyFirebaseToken, (_req, res) => {
  res.status(200).json({
    success: true,
    iceServers: loadIceServers(),
  });
});

export default router;