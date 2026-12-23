// A completed local part is immutable. Persist its length and digest only after
// close(), so a tab crash cannot advance the cursor past committed data.
const RANGE = 16777216,
  PART = 128 * 1024 * 1024,
  STAGE = 32 * 1024 * 1024;
const savedBytes = (f) => f.check?.bytes || 0;
async function hashBytes(data) {
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}
const partHash = (hashes) =>
  hashBytes(new TextEncoder().encode(hashes.join("")));
function validateRange(r, start, total, version) {
  const end = Math.min(start + RANGE, total);
  const range =
    r.headers.get("x-parcel-range") ||
    r.headers
      .get("content-range")
      ?.replace(/^bytes /, "")
      .replace("-", "/");
  if (
    !Number.isSafeInteger(total) ||
    start < 0 ||
    start >= total ||
    range !== [start, end - 1, total].join("/") ||
    Number(r.headers.get("x-parcel-length")) !== total ||
    version !== r.headers.get("x-parcel-version")
  ) {
    throw permanent(
      "The Drive version, size or range changed. Check the source before restarting this file.",
    );
  }
  return end;
}
async function fetchRange(f, signal, start, total, version, initial, onProgress) {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    let r;
    try {
      r =
        attempt === 0 && initial
          ? initial
          : await request(f, signal, start, RANGE);
      const end = validateRange(r, start, total, version);
      const part = new Uint8Array(end - start);
      let n = 0;
      for await (const chunk of r.body) {
        signal.throwIfAborted();
        if (chunk.length > part.length - n)
          throw permanent("Drive sent more data than requested.");
        if (typeof throttleBytes === "function")
          await throttleBytes(chunk.length, signal);
        part.set(chunk, n);
        n += chunk.length;
        if (onProgress) onProgress(start + n);
      }
      if (n !== part.length) throw Error("Incomplete data at " + size(start));
      if (
        /^\s*<(?:!doctype\s+html|html|head|body|script|form)\b/i.test(
          new TextDecoder().decode(part.subarray(0, 512)),
        )
      )
        throw permanent("Google returned a web page instead of a file.");
      if (
        start === 0 &&
        /\.(mp4|mov|m4v)$/i.test(f.name || "") &&
        !validAtom(part)
      )
        throw permanent("The file did not have a valid movie header.");
      f.retryAt = 0;
      return part;
    } catch (e) {
      await r?.body?.cancel().catch(() => {});
      if (e.permanent || signal.aborted || attempt >= 3) throw e;
      f.retryAt = Date.now() + 800 * 2 ** attempt;
      dirty = true;
      await sleep(800 * 2 ** attempt, signal);
    }
  }
}
// Chrome can leave an empty file when a tab closes during a write. Only
// touch the exact placeholder recorded by this transfer, never other files.
async function clearPending(dir, c) {
  if (!c.pending) return;
  try {
    const handle = await dir.getFileHandle(c.pending);
    if ((await handle.getFile()).size === 0) await dir.removeEntry(c.pending);
  } catch {}
  delete c.pending;
}
async function writePart(j, f, dir, signal, first) {
  const c = f.check,
    part = { name: crypto.randomUUID() + ".part", length: 0 };
  c.pending = part.name;
  await store(j);
  const handle = await dir.getFileHandle(part.name, { create: true });
  const writer = await handle.createWritable({ mode: "exclusive" });
  const hashes = [];
  let interrupted = null;
  let nextPromise = null;
  const startFetch = (offset, initial) => {
    const p = fetchRange(
      f,
      signal,
      offset,
      c.total,
      c.version,
      initial,
      (liveBytes) => {
        if (liveBytes > f.bytes) {
          f.bytes = liveBytes;
          recordSpeed(f, f.bytes);
          dirty = true;
        }
      },
    );
    // Avoid unhandled rejection if we exit before awaiting the prefetched range.
    p.catch(() => {});
    return p;
  };
  try {
    let cursor = c.bytes + part.length;
    if (cursor < c.total && part.length < PART) {
      nextPromise = startFetch(cursor, first);
      first = null;
    }
    while (nextPromise) {
      let chunk;
      try {
        chunk = await nextPromise;
      } catch (e) {
        interrupted = e;
        nextPromise = null;
        break;
      }
      cursor += chunk.length;
      // Pipeline the next range over the network while writing & hashing this one.
      nextPromise =
        cursor < c.total && part.length + chunk.length < PART
          ? startFetch(cursor, null)
          : null;
      await Promise.all([
        writer.write(chunk),
        hashBytes(chunk).then((h) => hashes.push(h)),
      ]);
      part.length += chunk.length;
      if (c.bytes + part.length > f.bytes) f.bytes = c.bytes + part.length;
      recordSpeed(f, f.bytes);
      dirty = true;
    }
    if (!part.length) throw interrupted || Error("Empty part");
    part.hash = await partHash(hashes);
    await writer.close();
    const disk = await handle.getFile();
    if (disk.size !== part.length) throw Error("Incomplete local checkpoint");
    part.modified = disk.lastModified;
    delete c.pending;
    c.parts.push(part);
    c.bytes += part.length;
    await store(j);
  } catch (e) {
    await writer.abort().catch(() => {});
    if (!c.parts.includes(part))
      await dir.removeEntry(part.name).catch(() => {});
    throw e;
  }
  if (interrupted) throw interrupted;
}
async function removeParts(j, c) {
  if (!c) return;
  try {
    const dir = await j.dir.getDirectoryHandle(c.dir);
    await clearPending(dir, c);
    for (const part of c.parts) {
      try {
        const file = await (await dir.getFileHandle(part.name)).getFile();
        if (file.size === part.length && file.lastModified === part.modified)
          await dir.removeEntry(part.name);
      } catch {}
    }
    await j.dir.removeEntry(c.dir);
  } catch {}
}
async function discardParts(j, f) {
  const c = f.check;
  delete f.check;
  delete f.assembly;
  await store(j);
  await removeParts(j, c);
}
async function* assemble(dir, c, f, signal) {
  let verified = 0;
  for (const part of c.parts) {
    signal.throwIfAborted();
    const disk = await (await dir.getFileHandle(part.name)).getFile();
    if (disk.size !== part.length)
      throw permanent("Checkpoint size changed. Restart this file.");
    const hashes = [];
    for (let pos = 0; pos < part.length; pos += RANGE) {
      signal.throwIfAborted();
      const chunk = new Uint8Array(
        await disk.slice(pos, pos + RANGE).arrayBuffer(),
      );
      hashes.push(await hashBytes(chunk));
      verified += chunk.length;
      f.assembly = verified;
      dirty = true;
      yield chunk;
    }
    if ((await partHash(hashes)) !== part.hash)
      throw permanent("A local part was modified. Restart this file.");
  }
  if (verified !== c.total)
    throw permanent("Checkpoint did not match the file length.");
}
function fromIterator(it, headers) {
  return new Response(
    new ReadableStream(
      {
        async pull(controller) {
          const { value, done } = await it.next();
          if (done) controller.close();
          else controller.enqueue(value);
        },
        cancel() {
          return it.return();
        },
      },
      { highWaterMark: 0 },
    ),
    { headers },
  );
}
async function download(j, f, signal) {
  let c = f.check;
  const offset = savedBytes(f);
  f.bytes = offset;
  const first =
    c && offset === c.total
      ? null
      : await request(
          f,
          signal,
          !f.type && (c || video(f) || !f.name) ? offset : null,
          RANGE,
        );
  if (first && first.status !== 206 && !first.headers.has("x-parcel-range")) {
    if (c) {
      await first.body?.cancel();
      throw permanent(
        "Google stopped serving ranges. Restart this file or import it.",
      );
    }
    return first;
  }
  const total = c?.total ?? Number(first.headers.get("x-parcel-length"));
  const version = c?.version ?? first.headers.get("x-parcel-version");
  if (first) {
    try {
      validateRange(first, offset, total, version);
    } catch (e) {
      await first.body.cancel();
      throw e;
    }
    if (!f.name)
      f.name =
        decodeURIComponent(first.headers.get("x-parcel-name") || "") || f.id;
  }
  f.total = total;
  if (!c && (total < STAGE || !version)) {
    if (!version && total > RANGE) {
      await first.body.cancel();
      const full = await request(f, signal, null);
      if (
        full.status !== 200 ||
        Number(full.headers.get("x-parcel-length")) !== total
      ) {
        await full.body?.cancel();
        throw permanent(
          "No consistent Drive version available. Import the original.",
        );
      }
      return full;
    }
    async function* small() {
      for (let n = 0; n < total; n += RANGE)
        yield await fetchRange(
          f,
          signal,
          n,
          total,
          version,
          n === 0 ? first : null,
        );
    }
    return fromIterator(small(), first.headers);
  }
  if (!c) {
    c = f.check = {
      dir: "Parcel-parts-" + crypto.randomUUID(),
      total,
      bytes: 0,
      version,
      parts: [],
    };
    await store(j);
  }
  let dir;
  try {
    dir = await j.dir.getDirectoryHandle(c.dir, { create: !c.bytes });
    await clearPending(dir, c);
    for (const part of c.parts) {
      const disk = await (await dir.getFileHandle(part.name)).getFile();
      if (disk.size !== part.length || disk.lastModified !== part.modified)
        throw Error();
    }
  } catch {
    await first?.body?.cancel();
    throw permanent(
      "Local parts are missing or changed. Restore the destination or restart this file.",
    );
  }
  while (c.bytes < total) {
    signal.throwIfAborted();
    await writePart(j, f, dir, signal, c.bytes === offset ? first : null);
  }
  signal.throwIfAborted();
  speedTrack.delete(f);
  f.assembly = 0;
  return fromIterator(assemble(dir, c, f, signal), {
    "x-parcel-length": String(total),
  });
}
