export interface IceServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
}

function parseUrlList(raw?: string): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

export function loadIceServers(env: NodeJS.ProcessEnv = process.env): IceServerConfig[] {
  if (env.ICE_SERVERS?.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(env.ICE_SERVERS);
    } catch {
      throw new Error("ICE_SERVERS debe ser un JSON válido.");
    }
    if (!Array.isArray(parsed) || parsed.length === 0) {
      throw new Error("ICE_SERVERS debe ser un arreglo JSON no vacío.");
    }
    for (const entry of parsed) {
      if (
        !entry ||
        typeof entry !== "object" ||
        (typeof (entry as IceServerConfig).urls !== "string" &&
          !Array.isArray((entry as IceServerConfig).urls))
      ) {
        throw new Error("Cada elemento de ICE_SERVERS debe incluir la propiedad 'urls'.");
      }
    }
    return parsed as IceServerConfig[];
  }

  const servers: IceServerConfig[] = [];
  const stunUrls = parseUrlList(env.STUN_URLS);

  if (stunUrls.length > 0) {
    servers.push({ urls: stunUrls.length === 1 ? stunUrls[0] : stunUrls });
  } else {
    console.warn("[ice] STUN_URLS no definida; usando servidor STUN público por defecto.");
    servers.push({ urls: "stun:stun.l.google.com:19302" });
  }

  const turnUrls = parseUrlList(env.TURN_URLS || env.TURN_URL);
  if (turnUrls.length > 0) {
    const username = env.TURN_USERNAME?.trim();
    const credential = env.TURN_CREDENTIAL?.trim();
    if (!username || !credential) {
      throw new Error("Configura TURN_USERNAME y TURN_CREDENTIAL cuando definas TURN_URLS.");
    }
    servers.push({
      urls: turnUrls.length === 1 ? turnUrls[0] : turnUrls,
      username,
      credential,
    });
  }

  return servers;
}