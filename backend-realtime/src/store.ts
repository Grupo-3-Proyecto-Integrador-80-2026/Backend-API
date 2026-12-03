import { Firestore, Timestamp, Transaction } from "firebase-admin/firestore";
import { EventError, ParticipantProfile, RoomStore } from "./events";

export function firestoreRooms(db: Firestore): RoomStore {
  async function check(tx: Transaction, roomId: string, uid: string): Promise<ParticipantProfile> {
    const [room, user, marker] = await tx.getAll(
      db.collection("rooms").doc(roomId),
      db.collection("users").doc(uid),
      db.collection("accountDeletions").doc(uid)
    );

    if (!user.exists || marker.exists) throw new EventError("ACCOUNT_INACTIVE");
    if (!room.exists || room.get("deleting")) throw new EventError("ROOM_NOT_FOUND");

    const owner = room.get("ownerId");
    if (owner !== uid && (await tx.get(db.collection("accountDeletions").doc(owner))).exists) {
      throw new EventError("ROOM_NOT_FOUND");
    }

    const username = String(user.get("username") || "Estudiante");
    const firstName = String(user.get("firstName") || "").trim();
    const lastName = String(user.get("lastName") || "").trim();
    const displayName = `${firstName} ${lastName}`.trim() || username;
    const rawAvatar = user.get("avatarUrl");
    const avatarUrl = typeof rawAvatar === "string" && rawAvatar.trim() ? rawAvatar.trim() : null;

    return { uid, username, displayName, avatarUrl };
  }

  return {
    watch: (roomId, changed, failed) =>
      db.collection("rooms").doc(roomId).onSnapshot(
        (room) => changed(room.exists && !room.get("deleting") ? room.get("name") : null),
        failed
      ),
    check: async (roomId, uid) => db.runTransaction((tx) => check(tx, roomId, uid)),
    append: (roomId, authorId, text) =>
      db.runTransaction(async (tx) => {
        const { username: authorName } = await check(tx, roomId, authorId);
        const ref = db.collection("messages").doc();
        const createdAt = Timestamp.now();
        tx.create(ref, { roomId, authorId, authorName, text, createdAt });
        return {
          id: ref.id,
          roomId,
          authorId,
          authorName,
          text,
          createdAt: createdAt.toDate().toISOString(),
        };
      }),
  };
}