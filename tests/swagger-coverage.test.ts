import { describe, expect, it, vi } from "vitest";

vi.mock("../src/config/firebase", () => ({
  auth: { verifyIdToken: vi.fn() },
  db: { collection: () => ({ doc: () => ({}) }) },
}));

import app from "../src/app";
import swaggerSpec from "../src/config/swagger";

type Layer = {
  name?: string;
  route?: { path: string; methods: Record<string, boolean> };
  handle?: { stack?: Layer[] };
  matchers?: ((path: string) => { path: string } | false)[];
};

type SwaggerSpec = {
  info: { description: string };
  paths: Record<string, Record<string, unknown>>;
};

const spec = swaggerSpec as unknown as SwaggerSpec;
const HTTP_METHODS = new Set(["get", "post", "patch", "put", "delete", "head", "options"]);

/** Routers montados en app.ts (Express 5 guarda la pila en app.router). */
function mountedRouters(): Layer[] {
  const expressApp = app as unknown as { router?: { stack: Layer[] } };
  return (expressApp.router?.stack ?? []).filter(
    (layer) => layer.name === "router" && layer.handle?.stack
  );
}

/**
 * El matcher del router devuelve el prefijo que consumió. Se prueba con cada
 * ruta documentada para descubrir el prefijo de montaje sin acoplarse a app.ts.
 */
function mountPrefix(layer: Layer): string | undefined {
  for (const candidate of Object.keys(spec.paths)) {
    const match = layer.matchers?.[0]?.(candidate);
    if (match && match.path) return match.path.replace(/\/$/, "") || "/";
  }
  return undefined;
}

function expressOperations(): string[] {
  const operations: string[] = [];

  for (const router of mountedRouters()) {
    const prefix = mountPrefix(router);

    for (const layer of router.handle!.stack!) {
      if (!layer.route) continue;

      // Si el router no coincide con ninguna ruta documentada, sus rutas
      // quedan marcadas para que la comparación las reporte como faltantes.
      const fullPath = prefix
        ? `${prefix}${layer.route.path}`.replace(/\/+/g, "/").replace(/\/$/, "") || "/"
        : `<router-sin-documentar>${layer.route.path}`;
      const openApiPath = fullPath.replace(/:([A-Za-z0-9_]+)/g, "{$1}");

      for (const [method, enabled] of Object.entries(layer.route.methods)) {
        if (enabled && HTTP_METHODS.has(method)) {
          operations.push(`${method.toUpperCase()} ${openApiPath}`);
        }
      }
    }
  }

  return operations;
}

function documentedOperations(): string[] {
  return Object.entries(spec.paths).flatMap(([path, operations]) =>
    Object.keys(operations)
      .filter((method) => HTTP_METHODS.has(method))
      .map((method) => `${method.toUpperCase()} ${path}`)
  );
}

describe("Cobertura de Swagger", () => {
  it("documenta todos los endpoints REST que expone Express", () => {
    const missing = expressOperations().filter((operation) => {
      const [method, path] = operation.split(" ");
      return !spec.paths[path]?.[method.toLowerCase()];
    });

    expect(missing).toEqual([]);
  });

  it("no documenta operaciones REST que ya no existen (salvo /health del servicio de tiempo real)", () => {
    const express = new Set(expressOperations());
    const orphan = documentedOperations().filter(
      (operation) => operation !== "GET /health" && !express.has(operation)
    );

    expect(orphan).toEqual([]);
  });

  it("resume los eventos de chat, presencia, video y estados en la descripción de Swagger", () => {
    for (const event of [
      "room:join",
      "room:leave",
      "presence:joined",
      "presence:left",
      "message:send",
      "message:new",
      "webrtc:offer",
      "webrtc:answer",
      "webrtc:ice-candidate",
      "media:state",
      "media:updated",
      "screen:start",
      "screen:stop",
      "auth:expiring",
      "auth:renew",
    ]) {
      expect(spec.info.description).toContain(event);
    }
  });
});
