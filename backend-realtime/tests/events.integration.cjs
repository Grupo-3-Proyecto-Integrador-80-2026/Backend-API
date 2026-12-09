const test = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { createServer } = require("node:http");
const { io: connect } = require("socket.io-client");
const { createSocketServer, parseOrigins } = require("../dist/socket");
const { registerRoomEvents, EventError } = require("../dist/events");
const { loadIceServers } = require("../dist/ice");

test("handshake, membresía, mensajes persistidos y presencia por UID", { timeout: 8000 }, async (t) => {
  const http = createServer();
  const io = createSocketServer(http, "http://localhost", async (token) => {
    if (token === "invalid") throw Error();
    return { uid: token, exp: Math.floor(Date.now() / 1000) + 3600 };
  });
  const a = "a".repeat(20), b = "b".repeat(20), saved = [];
  const watchers = new Map();
  registerRoomEvents(
    io,
    {
      watch(id, changed) {
        if (!watchers.has(id)) watchers.set(id, new Set());
        watchers.get(id).add(changed);
        return () => watchers.get(id).delete(changed);
      },
      async check(id, uid) {
        if (![a, b].includes(id)) throw new EventError("ROOM_NOT_FOUND");
        return { uid, username: uid, displayName: uid, avatarUrl: null };
      },
      async append(roomId, authorId, text) {
        const message = { id: "msg", roomId, authorId, authorName: authorId, text, createdAt: new Date().toISOString() };
        saved.push(message);
        return message;
      },
    },
    [{ urls: "stun:stun.example.org:3478" }]
  );

  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  t.after(() => io.close());

  const client = (token) => {
    const socket = connect(`http://127.0.0.1:${http.address().port}`, {
      auth: { token },
      transports: ["websocket"],
      reconnectionDelay: 30,
    });
    t.after(() => socket.disconnect());
    return socket;
  };

  for (const [token, code] of [[undefined, "AUTH_REQUIRED"], ["invalid", "INVALID_TOKEN"]]) {
    assert.equal((await once(client(token), "connect_error"))[0].message, code);
  }

  const [ana, luis, sol, tab] = await Promise.all(
    ["ana", "luis", "sol", "luis"].map(async (uid) => {
      const socket = client(uid);
      await once(socket, "connect");
      return socket;
    })
  );

  const join = (socket, roomId, opts = {}) => socket.emitWithAck("room:join", { roomId, ...opts });
  assert.equal((await join(ana, "x".repeat(20))).code, "ROOM_NOT_FOUND");

  const anaJoin = await join(ana, a);
  assert.deepEqual(anaJoin.members, ["ana"]);
  assert.deepEqual(anaJoin.iceServers, [{ urls: "stun:stun.example.org:3478" }]);

  const joined = once(ana, "presence:joined");
  await join(luis, a);
  assert.equal((await joined)[0].roomId, a);
  assert.equal((await joined)[0].uid, "luis");

  await join(sol, b);
  assert.equal((await sol.emitWithAck("message:send", { roomId: a, text: "hola" })).code, "NOT_IN_ROOM");

  let leaked = false;
  sol.on("message:new", () => { leaked = true; });
  const received = once(luis, "message:new");
  const ack = await ana.emitWithAck("message:send", { roomId: a, text: " hola ", authorId: "sol" });
  assert.deepEqual(ack.message, saved[0]);
  assert.equal(saved[0].authorId, "ana");
  assert.deepEqual((await received)[0], saved[0]);

  await join(tab, a);
  const departures = [];
  ana.on("presence:left", (event) => departures.push(event));
  await luis.emitWithAck("room:leave", { roomId: a });
  const left = once(ana, "presence:left");
  tab.disconnect();
  await left;
  assert.deepEqual(departures, [{ roomId: a, uid: "luis" }]);

  await join(sol, b);
  assert.equal(leaked, false);
  assert.equal((await ana.emitWithAck("message:send", { roomId: a, text: "  " })).code, "INVALID_TEXT");
  assert.equal(saved.length, 1);

  const rejoined = once(ana, "presence:joined");
  tab.once("connect", () => join(tab, ` ${a} `));
  tab.connect();
  await rejoined;

  const again = once(tab, "message:new");
  await ana.emitWithAck("message:send", { roomId: a, text: "De vuelta" });
  assert.equal((await again)[0].text, "De vuelta");

  const recovered = new Promise((resolve) => tab.once("connect", () => resolve(join(tab, a))));
  tab.io.engine.close();
  assert.deepEqual((await recovered).members.sort(), ["ana", "luis"]);

  const afterRecovery = once(tab, "message:new");
  await ana.emitWithAck("message:send", { roomId: a, text: "Red recuperada" });
  assert.equal((await afterRecovery)[0].text, "Red recuperada");

  const closed = once(tab, "room:deleted");
  for (const changed of watchers.get(a)) changed(null);
  assert.deepEqual((await closed)[0], { roomId: a });
  assert.equal((await tab.emitWithAck("message:send", { roomId: a, text: "Ya no" })).code, "NOT_IN_ROOM");
});

test("TS-03: señalización WebRTC (offer/answer/ICE), estado AV con 4 pares, aislamiento y salida limpia", { timeout: 8000 }, async (t) => {
  const ice = loadIceServers({
    STUN_URLS: "stun:free.expressturn.com:3478",
    TURN_URLS: "turn:free.expressturn.com:3478",
    TURN_USERNAME: "qa_user",
    TURN_CREDENTIAL: "qa_pass",
  });
  assert.equal(ice.length, 2);

  const http = createServer();
  const io = createSocketServer(http, "http://localhost", async (token) => ({
    uid: token,
    exp: Math.floor(Date.now() / 1000) + 3600,
  }));

  const roomA = "A".repeat(20);
  const roomB = "B".repeat(20);
  registerRoomEvents(
    io,
    {
      watch: () => () => {},
      async check(_id, uid) {
        return { uid, username: uid, displayName: `Est ${uid}`, avatarUrl: null };
      },
      async append() { throw new EventError("NOT_IMPLEMENTED"); },
    },
    ice
  );

  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  t.after(() => io.close());

  const connectUser = async (uid) => {
    const s = connect(`http://127.0.0.1:${http.address().port}`, {
      auth: { token: uid },
      transports: ["websocket"],
    });
    t.after(() => s.disconnect());
    await once(s, "connect");
    return s;
  };

  const [ana, luis, sol, maria, intruso] = await Promise.all(
    ["ana", "luis", "sol", "maria", "intruso"].map(connectUser)
  );

  await ana.emitWithAck("room:join", { roomId: roomA, audioEnabled: true, videoEnabled: false });
  await luis.emitWithAck("room:join", { roomId: roomA, audioEnabled: false, videoEnabled: true });
  await intruso.emitWithAck("room:join", { roomId: roomB });

  // Estado AV sincronizado y visible para llegadas tardías
  const mediaEvent = once(ana, "media:updated");
  const mediaAck = await luis.emitWithAck("media:state", { roomId: roomA, audioEnabled: true });
  assert.equal(mediaAck.ok, true);
  assert.deepEqual((await mediaEvent)[0], {
    roomId: roomA,
    uid: "luis",
    audioEnabled: true,
    videoEnabled: true,
  });

  const solJoin = await sol.emitWithAck("room:join", { roomId: roomA });
  assert.equal(solJoin.iceServers.length, 2);
  const luisState = solJoin.participants.find((p) => p.uid === "luis");
  assert.equal(luisState.audioEnabled, true);
  assert.equal(luisState.videoEnabled, true);

  await maria.emitWithAck("room:join", { roomId: roomA });
  assert.equal((await maria.emitWithAck("room:join", { roomId: roomA })).participants.length, 4);

  // Intercambio SDP Offer -> Answer -> ICE Candidate (forzando 'from' en servidor)
  const offerReceived = once(ana, "webrtc:offer");
  const offerAck = await maria.emitWithAck("webrtc:offer", {
    roomId: roomA,
    to: "ana",
    from: "spoof",
    sdp: { type: "offer", sdp: "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n" },
  });
  assert.equal(offerAck.ok, true);
  assert.equal((await offerReceived)[0].from, "maria");

  const answerReceived = once(maria, "webrtc:answer");
  await ana.emitWithAck("webrtc:answer", {
    roomId: roomA,
    to: "maria",
    sdp: { type: "answer", sdp: "v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\n" },
  });
  assert.equal((await answerReceived)[0].from, "ana");

  const iceReceived = once(ana, "webrtc:ice-candidate");
  await maria.emitWithAck("webrtc:ice-candidate", {
    roomId: roomA,
    to: "ana",
    candidate: { candidate: "candidate:1 1 UDP 2122260223 192.0.2.1 50000 typ host", sdpMid: "0", sdpMLineIndex: 0 },
  });
  assert.equal((await iceReceived)[0].from, "maria");

  // Validaciones y aislamiento de sala
  assert.equal((await intruso.emitWithAck("webrtc:offer", {
    roomId: roomA, to: "ana", sdp: { type: "offer", sdp: "v=0" }
  })).code, "NOT_IN_ROOM");
  assert.equal((await ana.emitWithAck("webrtc:offer", {
    roomId: roomA, to: "intruso", sdp: { type: "offer", sdp: "v=0" }
  })).code, "PEER_NOT_IN_ROOM");
  assert.equal((await ana.emitWithAck("webrtc:offer", {
    roomId: roomA, to: "ana", sdp: { type: "offer", sdp: "v=0" }
  })).code, "SELF_SIGNAL_NOT_ALLOWED");
  assert.equal((await ana.emitWithAck("media:state", { roomId: roomA })).code, "INVALID_MEDIA_STATE");

  // Salida limpia notifica y elimina al par
  const mariaLeft = once(ana, "presence:left");
  maria.disconnect();
  assert.deepEqual((await mariaLeft)[0], { roomId: roomA, uid: "maria" });
  assert.equal((await ana.emitWithAck("webrtc:offer", {
    roomId: roomA, to: "maria", sdp: { type: "offer", sdp: "v=0" }
  })).code, "PEER_NOT_IN_ROOM");
});
test("US-13 y US-14: estados AV y pantalla compartida con 4 participantes, llegada tardía y cambios repetidos", { timeout: 10000 }, async (t) => {
  const http = createServer();
  const io = createSocketServer(http, "http://localhost", async (token) => ({
    uid: token,
    exp: Math.floor(Date.now() / 1000) + 3600,
  }));
  const room = "S".repeat(20);
  const other = "O".repeat(20);
  registerRoomEvents(io, {
    watch: () => () => {},
    async check(_id, uid) {
      return { uid, username: uid, displayName: `Est ${uid}`, avatarUrl: null };
    },
    async append() { throw new EventError("NOT_IMPLEMENTED"); },
  });

  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  t.after(() => io.close());

  const connectUser = async (uid) => {
    const s = connect(`http://127.0.0.1:${http.address().port}`, {
      auth: { token: uid },
      transports: ["websocket"],
      reconnection: false,
    });
    t.after(() => s.disconnect());
    await once(s, "connect");
    return s;
  };
  const record = (socket, event) => {
    const list = [];
    socket.on(event, (data) => list.push(data));
    return list;
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

  const [ana, luis, sol, maria, anaTab, intruso] = await Promise.all(
    ["ana", "luis", "sol", "maria", "ana", "intruso"].map(connectUser)
  );

  const anaJoin = await ana.emitWithAck("room:join", { roomId: room, audioEnabled: true, videoEnabled: true });
  assert.equal(anaJoin.presenterUid, null);
  assert.equal(anaJoin.participants[0].screenSharing, false);
  await luis.emitWithAck("room:join", { roomId: room, audioEnabled: true, videoEnabled: true });
  await sol.emitWithAck("room:join", { roomId: room });
  await intruso.emitWithAck("room:join", { roomId: other });

  const luisStarted = record(luis, "screen:started");
  const solStarted = record(sol, "screen:started");
  const anaStarted = record(ana, "screen:started");
  const intrusoStarted = record(intruso, "screen:started");
  const luisMedia = record(luis, "media:updated");

  // Validaciones: fuera de la sala y sala incorrecta
  assert.equal((await intruso.emitWithAck("screen:start", { roomId: room })).code, "NOT_IN_ROOM");
  assert.equal((await ana.emitWithAck("screen:start", { roomId: "corto" })).code, "INVALID_ROOM_ID");

  // Ana empieza a presentar: todos los demás lo saben, quien presenta solo recibe el ACK
  const start = await ana.emitWithAck("screen:start", { roomId: room });
  assert.deepEqual(start, { ok: true, roomId: room, presenterUid: "ana" });
  // Pulsar otra vez no duplica el aviso
  assert.equal((await ana.emitWithAck("screen:start", { roomId: room })).ok, true);

  // Una sola persona presenta a la vez
  assert.deepEqual(await luis.emitWithAck("screen:start", { roomId: room }), {
    ok: false,
    code: "SCREEN_SHARE_BUSY",
    presenterUid: "ana",
  });
  // Detener sin estar presentando no cambia nada
  assert.deepEqual(await luis.emitWithAck("screen:stop", { roomId: room }), {
    ok: true,
    roomId: room,
    presenterUid: "ana",
  });

  // Luis silencia el micrófono mientras Ana presenta
  await luis.emitWithAck("media:state", { roomId: room, audioEnabled: false });

  // Llegada tardía: María ve desde el primer momento quién presenta y quién está silenciado
  const mariaJoin = await maria.emitWithAck("room:join", { roomId: room });
  assert.equal(mariaJoin.presenterUid, "ana");
  const byUid = Object.fromEntries(mariaJoin.participants.map((p) => [p.uid, p]));
  assert.equal(byUid.ana.screenSharing, true);
  assert.equal(byUid.luis.audioEnabled, false);
  assert.equal(byUid.luis.videoEnabled, true);
  assert.equal(byUid.luis.screenSharing, false);
  assert.equal(mariaJoin.participants.length, 4);

  // Cambios repetidos: 20 veces micrófono, cámara y pantalla sin que se caiga nadie
  const anaStopped = record(maria, "screen:stopped");
  for (let i = 0; i < 20; i++) {
    const on = i % 2 === 1;
    await Promise.all([
      sol.emitWithAck("media:state", { roomId: room, audioEnabled: on, videoEnabled: !on }),
      ana.emitWithAck(on ? "screen:start" : "screen:stop", { roomId: room }),
    ]);
  }
  // El mismo estado repetido no se difunde otra vez
  const before = luisMedia.length;
  await sol.emitWithAck("media:state", { roomId: room, audioEnabled: true, videoEnabled: false });
  await settle();
  assert.equal(luisMedia.length, before);

  for (const socket of [ana, luis, sol, maria]) assert.equal(socket.connected, true);
  assert.equal(anaStopped.length, 10);
  assert.ok(anaStopped.every((e) => e.uid === "ana" && e.reason === "stopped"));
  assert.equal(luisStarted.length, 11); // el inicio de Ana antes de la ronda y 10 dentro de ella
  assert.equal(solStarted.length, 11);
  assert.equal(anaStarted.length, 0);
  assert.equal(intrusoStarted.length, 0);
  // Tras la ronda, Ana quedó presentando y Sol con micrófono encendido y cámara apagada
  const state = await maria.emitWithAck("room:join", { roomId: room });
  assert.equal(state.presenterUid, "ana");
  const sol2 = state.participants.find((p) => p.uid === "sol");
  assert.deepEqual([sol2.audioEnabled, sol2.videoEnabled], [true, false]);

  // Otra pestaña de Ana entra: no cambia quién presenta, pero esa pestaña no puede detenerlo
  await anaTab.emitWithAck("room:join", { roomId: room });
  assert.equal((await anaTab.emitWithAck("screen:start", { roomId: room })).code, "SCREEN_SHARE_BUSY");

  // Cerrar la pestaña que presenta termina la presentación sin sacar a Ana de la sala
  const presenceLeft = record(luis, "presence:left");
  const stoppedByLeave = once(luis, "screen:stopped");
  ana.disconnect();
  assert.deepEqual((await stoppedByLeave)[0], { roomId: room, uid: "ana", reason: "left" });
  await settle();
  assert.equal(presenceLeft.length, 0);

  // Ahora Luis puede presentar; si se desconecta, primero llega screen:stopped y luego presence:left
  assert.equal((await luis.emitWithAck("screen:start", { roomId: room })).ok, true);
  const order = [];
  sol.on("screen:stopped", (e) => order.push(["screen:stopped", e.uid, e.reason]));
  sol.on("presence:left", (e) => order.push(["presence:left", e.uid]));
  const luisLeft = once(sol, "presence:left");
  luis.disconnect();
  await luisLeft;
  assert.deepEqual(order, [["screen:stopped", "luis", "left"], ["presence:left", "luis"]]);
  assert.equal((await sol.emitWithAck("room:join", { roomId: room })).presenterUid, null);
});

test("S5-C07: aviso antes de vencer el token, renovación sin cortar la conexión y vencimiento", { timeout: 10000 }, async (t) => {
  // El token de prueba es "uid@segundos": el UID y cuántos segundos le quedan.
  const http = createServer();
  const io = createSocketServer(
    http,
    "http://localhost",
    async (token) => {
      const [uid, seconds] = token.split("@");
      if (!uid || !seconds) throw Error();
      return { uid, exp: Math.floor(Date.now() / 1000) + Number(seconds) };
    },
    { renewNoticeMs: 1500 }
  );
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  t.after(() => io.close());

  const connectUser = async (token) => {
    const s = connect(`http://127.0.0.1:${http.address().port}`, {
      auth: { token },
      transports: ["websocket"],
      reconnection: false,
    });
    t.after(() => s.disconnect());
    await once(s, "connect");
    return s;
  };

  const ana = await connectUser("ana@3");
  const [warning] = await once(ana, "auth:expiring");
  assert.ok(Date.parse(warning.expiresAt) > Date.now());

  assert.equal((await ana.emitWithAck("auth:renew", {})).code, "AUTH_REQUIRED");
  assert.equal((await ana.emitWithAck("auth:renew", { token: "malo" })).code, "INVALID_TOKEN");
  assert.equal((await ana.emitWithAck("auth:renew", { token: "luis@3600" })).code, "TOKEN_UID_MISMATCH");
  // Reenviar el mismo token (o uno en caché) no alarga la sesión ni repite el aviso
  let warnings = 0;
  ana.on("auth:expiring", () => { warnings++; });
  assert.equal((await ana.emitWithAck("auth:renew", { token: "ana@1" })).code, "TOKEN_NOT_NEWER");
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(warnings, 0);
  const renewed = await ana.emitWithAck("auth:renew", { token: "ana@3600" });
  assert.equal(renewed.ok, true);
  assert.ok(Date.parse(renewed.expiresAt) > Date.now() + 3500 * 1000);

  // Sin renovar, el servidor cierra la conexión al vencer el token
  const luis = await connectUser("luis@1");
  const [reason] = await once(luis, "disconnect");
  assert.equal(reason, "io server disconnect");

  // Ana renovó a tiempo: sigue conectada después de su vencimiento original
  await new Promise((resolve) => setTimeout(resolve, 3200));
  assert.equal(ana.connected, true);
});

test("S5-C07: FRONTEND_ORIGIN acepta varios orígenes y vistas previas de Vercel", () => {
  const allowed = parseOrigins(
    "https://miniproyecto-2-inky.vercel.app/, https://miniproyecto-2-*-grupo3.vercel.app"
  );
  assert.equal(allowed("https://miniproyecto-2-inky.vercel.app"), true);
  assert.equal(allowed("https://miniproyecto-2-git-feature-us-14-grupo3.vercel.app"), true);
  assert.equal(allowed("https://miniproyecto-2-a1b2c3d4e-grupo3.vercel.app"), true);
  assert.equal(allowed("https://miniproyecto-2-x-otro.vercel.app"), false);
  assert.equal(allowed("https://evil.com/?https://miniproyecto-2-inky.vercel.app"), false);
  assert.equal(allowed("https://miniproyecto-2-a.b-grupo3.vercel.app"), false);
  assert.equal(allowed("http://miniproyecto-2-inky.vercel.app"), false);
  assert.equal(allowed(undefined), true);
  assert.throws(() => parseOrigins(" , "));
});
