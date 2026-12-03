const test = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { createServer } = require("node:http");
const { io: connect } = require("socket.io-client");
const { createSocketServer } = require("../dist/socket");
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