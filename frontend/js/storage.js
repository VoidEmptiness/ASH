
const MEDIA_DIR = "ash-media";
const EXT = ".media";

let dirPromise = null;

export function opfsSupported() {
  return Boolean(navigator.storage && typeof navigator.storage.getDirectory === "function");
}

async function mediaDir() {
  if (!opfsSupported()) {
    throw new Error("OPFS не поддерживается этим браузером");
  }
  if (!dirPromise) {
    dirPromise = navigator.storage.getDirectory().then((root) => root.getDirectoryHandle(MEDIA_DIR, { create: true }));
  }
  return dirPromise;
}

function fileName(trackId) {
  return `${trackId}${EXT}`;
}

export async function saveMedia(trackId, blob, onProgress) {
  const dir = await mediaDir();
  const handle = await dir.getFileHandle(fileName(trackId), { create: true });
  const writable = await handle.createWritable();
  try {
    const chunkSize = 1024 * 1024;
    let offset = 0;
    while (offset < blob.size) {
      const chunk = blob.slice(offset, offset + chunkSize);
      await writable.write(chunk);
      offset += chunk.size;
      onProgress?.(offset, blob.size);
    }
    await writable.close();
  } catch (error) {
    try {
      await writable.abort();
    } catch {
    }
    throw error;
  }
}

export async function hasMedia(trackId) {
  try {
    const dir = await mediaDir();
    await dir.getFileHandle(fileName(trackId));
    return true;
  } catch {
    return false;
  }
}

export async function readMedia(trackId, mime = "audio/mpeg") {
  const dir = await mediaDir();
  const handle = await dir.getFileHandle(fileName(trackId));
  const file = await handle.getFile();
  return new Blob([file], { type: mime || "audio/mpeg" });
}

export async function deleteMedia(trackId) {
  try {
    const dir = await mediaDir();
    await dir.removeEntry(fileName(trackId));
    return true;
  } catch {
    return false;
  }
}

export async function listMediaIds() {
  const dir = await mediaDir();
  const ids = [];
  for await (const [name, handle] of dir.entries()) {
    if (handle.kind === "file" && name.endsWith(EXT)) {
      ids.push(name.slice(0, -EXT.length));
    }
  }
  return ids;
}

export async function clearMedia() {
  const dir = await mediaDir();
  const names = [];
  for await (const [name, handle] of dir.entries()) {
    if (handle.kind === "file") names.push(name);
  }
  await Promise.allSettled(names.map((name) => dir.removeEntry(name)));
  return names.length;
}

export async function storageInfo() {
  const base = {
    supported: Boolean(navigator.storage && navigator.storage.estimate),
    usage: 0,
    quota: 0,
    persisted: false,
    details: {},
  };
  if (!navigator.storage) return base;
  if (navigator.storage.estimate) {
    try {
      const estimate = await navigator.storage.estimate();
      base.usage = estimate.usage || 0;
      base.quota = estimate.quota || 0;
      base.details = estimate.usageDetails || {};
    } catch {
    }
  }
  if (navigator.storage.persisted) {
    try {
      base.persisted = await navigator.storage.persisted();
    } catch {
    }
  }
  return base;
}

export async function requestPersistence() {
  if (!navigator.storage || !navigator.storage.persist) return false;
  try {
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}
