import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import app from "../src/app";
import swaggerSpec from "../src/config/swagger";

const mocks = vi.hoisted(() => ({ verifyIdToken: vi.fn() }));
vi.mock("../src/config/firebase", () => ({
  auth: mocks,
  db: { collection: () => ({ doc: () => ({}) }) },
}));

let server: Server;
let url: string;

beforeAll(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/webrtc/ice-servers`;
});

afterAll(() => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))));

beforeEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  mocks.verifyIdToken.mockResolvedValue({ uid: "student-1" });
});

describe("TS-03 | GET /api/webrtc/ice-servers y Swagger", () => {
  it("rechaza peticiones sin token (401)", async () => {
    const res = await fetch(url);
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ success: false, code: "AUTH_REQUIRED" });
  });

  it("devuelve STUN y TURN configurados por variables de entorno", async () => {
    vi.stubEnv("STUN_URLS", "stun:free.expressturn.com:3478");
    vi.stubEnv("TURN_URLS", "turn:free.expressturn.com:3478");
    vi.stubEnv("TURN_USERNAME", "demo_user");
    vi.stubEnv("TURN_CREDENTIAL", "demo_secret");

    const res = await fetch(url, { headers: { Authorization: "Bearer valid-token" } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      success: true,
      iceServers: [
        { urls: "stun:free.expressturn.com:3478" },
        { urls: "turn:free.expressturn.com:3478", username: "demo_user", credential: "demo_secret" },
      ],
    });
  });

  it("Swagger incluye el endpoint de WebRTC y versión 1.4.0", () => {
    const spec = swaggerSpec as { info: { version: string }; paths: Record<string, unknown> };
    expect(spec.info.version).toBe("1.4.0");
    expect(spec.paths).toHaveProperty("/api/webrtc/ice-servers");
  });
});