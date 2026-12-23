const $ = (s) => document.querySelector(s),
  input = $("form input"),
  dialog = $("dialog");
const icons = {
  link: "M10 13a5 5 0 0 0 7 0l4-4a5 5 0 0 0-7-7l-2 2M14 11a5 5 0 0 0-7 0l-4 4a5 5 0 0 0 7 7l2-2",
  down: "M12 3v12m-5-5 5 5 5-5M3 15v5h18v-5",
  folder: "M2 6q0-2 2-2h6l3 3h7q2 0 2 2v9q0 2-2 2H4q-2 0-2-2Z",
  external: "M14 4h6v6m0-6L10 14m0-9H4v15h15v-6",
};
document
  .querySelectorAll("i")
  .forEach(
    (i) =>
      (i.innerHTML =
        '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="' +
        icons[i.dataset.icon] +
        '"/></svg>'),
  );
const empty =
  '<div class="empty"><svg width="80" height="62" viewBox="0 0 80 62" stroke="#7665b4" stroke-width="2" stroke-linejoin="round" fill="none"><ellipse cx="40" cy="54" rx="32" ry="5" fill="#efedf9" stroke="none"/><path d="M11 35 22 17h36l11 18v16H11Z" fill="#eeeaff"/><path d="M11 35h18q11 15 22 0h18v16H11Z" fill="#ded5ff"/><path d="M40 3v24m-7-7 7 7 7-7M8 12l6 5m51 0 6-5" stroke-linecap="round" stroke="#6541e5"/></svg>';
const $valid = /^[-_a-zA-Z0-9]{1,200}$/;
function parse(link) {
  const url = new URL(link);
  if (
    url.protocol !== "https:" ||
    ![
      "drive.google.com",
      "docs.google.com",
      "drive.usercontent.google.com",
    ].includes(url.hostname)
  )
    throw Error();
  const m = url.pathname.match(/\/(folders|d)\/([-\w]+)/),
    id = m?.[2] || url.searchParams.get("id"),
    key = url.searchParams.get("resourcekey") || "";
  if (!id || !$valid.test(id) || (key && !$valid.test(key))) throw Error();
  const type = url.hostname === "docs.google.com" && url.pathname.split("/")[1];
  const ext = {
    document: "docx",
    spreadsheets: "xlsx",
    presentation: "pptx",
    drawings: "pdf",
  }[type];
  const folder = m?.[1] === "folders" || url.pathname.includes("folderview");
  return { id, key, folder, type: ext ? type : "", ext };
}

let jobs = [],
  destination,
  active,
  controller,
  tab = 0,
  expanded,
  ready = false,
  dirty = false;
const supported = typeof window.showDirectoryPicker === "function";
const warn = (t) => ($("#alert").textContent = t);
const escape = (s) =>
  String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
const size = (n) =>
  n >= 1048576
    ? (n / 1048576).toFixed(1) + " MB"
    : n >= 1024
      ? (n / 1024).toFixed(1) + " KB"
      : n + " B";
const database = new Promise((resolve, reject) => {
  const r = indexedDB.open("parcel-stream", 1);
  r.onupgradeneeded = () =>
    r.result.createObjectStore("jobs", { keyPath: "uid" });
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => reject(r.error);
});
async function store(j) {
  dirty = true;
  try {
    const db = await database;
    const tx = db.transaction("jobs", "readwrite");
    if (j) tx.objectStore("jobs").put(j);
    else tx.objectStore("jobs").clear();
    await new Promise((r, e) => {
      tx.oncomplete = r;
      tx.onabort = e;
    });
  } catch {
    warn(
      "Storage unavailable. Keep this tab open. Recovery after reload is unavailable.",
    );
  }
}
async function restore() {
  try {
    const db = await database;
    jobs = await new Promise((resolve, reject) => {
      const r = db.transaction("jobs").objectStore("jobs").getAll();
      r.onsuccess = () =>
        resolve(r.result.sort((a, b) => b.created - a.created));
      r.onerror = () => reject(r.error);
    });
    for (const j of jobs) {
      if (!["Saved", "Needs attention"].includes(j.state)) j.state = "Paused";
      for (const f of j.nodes)
        if (["Saving", "Retrying"].includes(f.state)) {
          f.state = "Waiting";
          f.bytes = 0;
        }
    }
  } catch {
    warn("History unavailable. Keep this tab open.");
  }
  ready = true;
  render();
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function request(f, signal) {
  const r = await fetch(f.folder ? "/listing" : "/media", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: f.id, key: f.key, type: f.type }),
    signal,
    cache: "no-store",
  });
  if (!r.ok) {
    const msg =
      (await r.json().catch(() => null))?.error ||
      "Service unavailable (" + r.status + ")";
    throw Object.assign(Error(msg), {
      permanent: r.status < 500 && r.status !== 429,
    });
  }
  if (!f.folder && (r.headers.get("x-parcel-file") !== "1" || !r.body))
    throw Error("Unexpected response. No file saved.");
  return r;
}

// Plan siblings in Drive order. A disallowed child must never fail its parent.
const clean = (name) => {
  let s =
    String(name)
      .toWellFormed()
      .normalize("NFC")
      .replace(/[<>:"/\\|?*\x00-\x1f\x7f-\x9f]/g, "_")
      .replace(/[\u200b\u202a-\u202e\u2066-\u2069\ufeff]/g, "")
      .trim()
      .replace(/[.\s]+$/u, "") || "_";
  if (
    /^(con|aux|prn|nul|clock\$|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])\s*(\.|$)/i.test(
      s,
    )
  )
    s = "_" + s;
  const encoder = new TextEncoder();
  if (encoder.encode(s).length > 220) {
    const tail = Array.from(s).slice(-20).join("");
    let head = "";
    for (const c of s) {
      if (encoder.encode(head + c + tail).length > 218) break;
      head += c;
    }
    s = head + "_" + tail;
  }
  return s;
};
const rejected = (e) =>
  e.name === "InvalidCharacterError" ||
  e.name === "SyntaxError" ||
  /name is not allowed|invalid (file|directory|entry) name|not a valid (file|directory|entry) name/i.test(
    e.message,
  );
function plan(f, names, base = clean(f.name)) {
  const pos = f.folder ? -1 : base.lastIndexOf(".");
  let name = base,
    n = 1;
  while (names.has(name.toUpperCase())) {
    const suffix = " (" + ++n + ")";
    name =
      pos > 0 ? base.slice(0, pos) + suffix + base.slice(pos) : base + suffix;
  }
  names.add(name.toUpperCase());
  f.local = name;
}
function siblings(j, f) {
  const path = f.path.join("/");
  return new Set(
    j.nodes
      .filter((x) => x !== f && x.local && x.path.join("/") === path)
      .map((x) => x.local.toUpperCase()),
  );
}
async function occupied(dir, f) {
  try {
    if (f.folder) await dir.getDirectoryHandle(f.local);
    else await dir.getFileHandle(f.local);
    return true;
  } catch (e) {
    if (e.name === "NotFoundError") return false;
    if (e.name === "TypeMismatchError") return true;
    throw e;
  }
}
async function allocate(j, dir, f) {
  const names = siblings(j, f);
  // Previous versions created the folder before probing children. Reopen that
  // folder on retry. Files always get a free name, including on old jobs.
  const reuse = f.folder && f.local && !f.planned && clean(f.local) === f.local;
  let base = clean(f.name);
  if (f.local && clean(f.local) === f.local) base = f.local;
  let fallback = false;
  for (;;) {
    plan(f, names, base);
    try {
      if (reuse && !fallback) {
        try {
          return await dir.getDirectoryHandle(f.local, { create: true });
        } catch (e) {
          if (e.name !== "TypeMismatchError") throw e;
        }
      }
      if (await occupied(dir, f)) continue;
      if (f.folder) {
        const d = await dir.getDirectoryHandle(f.local, { create: true });
        f.planned = false;
        return d;
      }
      return await dir.getFileHandle(f.local, { create: true });
    } catch (e) {
      if (!rejected(e)) throw e;
      if (fallback)
        throw Object.assign(
          Error(
            "Your browser rejected this " +
              (f.folder ? "folder" : "file") +
              " name. Other items can still be saved. Check the original name or file type in Drive.",
          ),
          { permanent: true },
        );
      // Keep the original extension so browser file-type restrictions still apply.
      const pos = base.lastIndexOf(".");
      const ext = !f.folder && pos >= 0 ? base.slice(pos) : "";
      base = (f.folder ? "Folder_" : "File_") + f.id.slice(0, 12) + ext;
      fallback = true;
    }
  }
}
async function parent(j, f) {
  let d = j.dir;
  for (const part of f.path)
    d = await d.getDirectoryHandle(part, { create: true });
  return d;
}
async function scanFolder(j, f, signal) {
  const { title, links, overflow } = await (await request(f, signal)).json();
  signal.throwIfAborted();
  if (!title || !Array.isArray(links)) throw Error("Invalid folder response");
  const dir = await parent(j, f);
  if (!f.name) f.name = title;
  await allocate(j, dir, f);
  const names = new Set(),
    children = [],
    ancestors = [...f.ancestors, f.id];
  for (const link of links) {
    signal.throwIfAborted();
    let child;
    try {
      child = parse(link.href);
    } catch {
      j.warning = "Some Drive links could not be read.";
      continue;
    }
    if (ancestors.includes(child.id)) {
      j.warning = "Circular folder links were skipped.";
      continue;
    }
    child.name = link.name || child.id;
    if (child.ext && !child.name.toLowerCase().endsWith("." + child.ext))
      child.name += "." + child.ext;
    child.path = [...f.path, f.local];
    child.ancestors = ancestors;
    child.state = "Waiting";
    child.bytes = 0;
    plan(child, names);
    child.planned = true;
    children.push(child);
  }
  if (overflow)
    j.warning =
      "Check the listed count against Drive. This listing may be truncated.";
  const at = j.nodes.indexOf(f) + 1;
  j.nodes.splice(at, 0, ...children);
  f.state = "Saved";
}
async function digest(file) {
  if (file.size > 16777216) return null;
  const bytes = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return Array.from(new Uint8Array(bytes), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
}
async function saveFile(j, f, signal) {
  f.bytes = 0;
  const r = await request(f, signal);
  const len = r.headers.get("x-parcel-length");
  f.total = len === null ? null : Number(len);
  const dir = await parent(j, f);
  if (!f.name)
    f.name = decodeURIComponent(r.headers.get("x-parcel-name") || "") || f.id;
  let file,
    writer,
    reader = r.body.getReader(),
    prefix = [],
    n = 0;
  try {
    while (n < 512) {
      const { value, done } = await reader.read();
      if (done) break;
      prefix.push(value);
      n += value.length;
    }
    const first = new TextDecoder()
      .decode(await new Blob(prefix).slice(0, 512).arrayBuffer())
      .trimStart();
    if (
      /^<(?:!doctype\s+html|html|head|body|script|form)\b/i.test(first) ||
      (!n && f.total !== 0)
    )
      throw Object.assign(Error("Unexpected Google response. No file saved."), {
        permanent: true,
      });
    signal.throwIfAborted();
    file = await allocate(j, dir, f);
    if ((await file.getFile()).size)
      throw Error("Destination changed. Retry to save a separate copy.");
    writer = await file.createWritable({ mode: "exclusive" });
    const write = async (chunk) => {
      signal.throwIfAborted();
      await writer.write(chunk);
      f.bytes += chunk.length;
      dirty = true;
    };
    for (const part of prefix) await write(part);
    prefix = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      await write(value);
    }
    if (f.total != null && f.bytes !== f.total)
      throw Error("Incomplete file. Retry download.");
    signal.throwIfAborted();
    await writer.close();
    writer = null;
    const result = await file.getFile();
    if (result.size !== f.bytes) throw Error("Saved size mismatch");
    f.modified = result.lastModified;
    f.hash = await digest(result);
    f.state = "Saved";
  } finally {
    await reader.cancel().catch(() => {});
    if (writer) await writer.abort().catch(() => {});
    if (file && f.state !== "Saved")
      try {
        const check = await dir.getFileHandle(f.local);
        if ((await file.isSameEntry(check)) && !(await check.getFile()).size)
          await dir.removeEntry(f.local);
      } catch {}
  }
}
async function processNode(j, f, signal) {
  for (let attempt = 0; attempt < 3; attempt++) {
    signal.throwIfAborted();
    f.state = "Saving";
    f.error = "";
    dirty = true;
    try {
      if (f.folder) await scanFolder(j, f, signal);
      else await saveFile(j, f, signal);
      break;
    } catch (e) {
      if (signal.aborted) {
        f.state = "Waiting";
        f.bytes = 0;
        throw e;
      }
      if (e.permanent || attempt === 2 || e instanceof DOMException) {
        f.state = "Failed";
        f.error = e.message;
        f.bytes = 0;
        break;
      }
      f.state = "Retrying";
      f.error = e.message;
      dirty = true;
      await sleep(600 * (attempt + 1));
    }
  }
  await store(j);
}
async function verify(j, signal) {
  for (const f of j.nodes) {
    signal.throwIfAborted();
    if (f.folder || f.state !== "Saved") continue;
    try {
      const dir = await parent(j, f);
      const file = await (await dir.getFileHandle(f.local)).getFile();
      if (
        file.size !== f.bytes ||
        (f.hash
          ? (await digest(file)) !== f.hash
          : file.lastModified !== f.modified)
      )
        throw Error("File changed");
    } catch {
      f.state = "Failed";
      f.error = "File missing or changed";
      f.bytes = 0;
      await store(j);
    }
  }
}
async function run(j) {
  const signal = controller.signal;
  try {
    if ((await j.dir.queryPermission({ mode: "readwrite" })) !== "granted")
      throw Error("Resume and grant folder access.");
    if (j.verify) {
      j.state = "Verifying";
      await verify(j, signal);
      j.verify = false;
    } else {
      j.state = "Scanning";
      await store(j);
      for (const f of j.nodes) {
        signal.throwIfAborted();
        if (f.folder && f.state === "Waiting") await processNode(j, f, signal);
      }
      j.state = "Saving";
      dirty = true;
      const pending = j.nodes.filter((f) => !f.folder && f.state === "Waiting");
      let i = 0;
      const runner = async () => {
        while (!signal.aborted && i < pending.length)
          await processNode(j, pending[i++], signal);
      };
      const results = await Promise.allSettled([runner(), runner(), runner()]);
      const rejected = results.find((x) => x.status === "rejected");
      if (rejected) throw rejected.reason;
    }
    signal.throwIfAborted();
    j.state = j.nodes.some((f) => f.state === "Failed")
      ? "Needs attention"
      : "Saved";
  } catch (e) {
    j.state = "Paused";
    j.error = signal.aborted ? "" : e.message;
    for (const f of j.nodes)
      if (["Retrying", "Saving"].includes(f.state)) {
        f.state = "Waiting";
        f.bytes = 0;
      }
  }
  await store(j);
  active = null;
  next();
}
function next() {
  render();
  if (active) return;
  const j = jobs.findLast((x) => x.state === "Queued");
  if (j) {
    active = j;
    controller = new AbortController();
    run(j);
  }
}

const btn = (action, title, index = "") =>
  '<button data-action="' +
  action +
  '" data-index="' +
  index +
  '">' +
  title +
  "</button>";
function render() {
  dirty = false;
  $("#count").textContent = jobs.length;
  $("#location").textContent = destination
    ? destination.name || "Selected folder"
    : "Select once for this session";
  $("#start").disabled = !supported || !ready;
  $("#choose").disabled = !supported;
  $("#unsupported").hidden = supported;
  $("#clear").disabled = !!active || !jobs.length;
  const scroll = $(".detail")?.scrollTop || 0;
  const html = jobs
    .map((j) => {
      const root = j.nodes[0],
        busy = active === j || j.state === "Queued",
        paused = j.state === "Paused";
      if (
        tab &&
        ![
          true,
          busy || paused,
          j.state === "Needs attention",
          j.state === "Saved",
        ][tab]
      )
        return "";
      const files = j.nodes.filter((f) => !f.folder),
        done = files.filter((f) => f.state === "Saved").length,
        failed = j.nodes.filter((f) => f.state === "Failed").length;
      const total = files.reduce((n, f) => n + f.bytes, 0);
      const detail = expanded === j.uid;
      const rows = detail
        ? j.nodes
            .map(
              (f, i) =>
                '<div class="file"><div>' +
                escape([...f.path, f.local || f.name || f.id].join(" / ")) +
                (f.folder ? " /" : "") +
                "<br><small>" +
                (f.folder
                  ? "Folder"
                  : size(f.bytes) +
                    (f.total != null ? " of " + size(f.total) : "")) +
                '</small><small class="error">' +
                escape(f.error) +
                (f.local && f.name && f.name !== f.local
                  ? "</small><small>Drive name · " + escape(f.name)
                  : "") +
                '</small></div><span class="tag ' +
                (f.state === "Failed"
                  ? "failed"
                  : f.state === "Saved"
                    ? "done"
                    : "") +
                '">' +
                f.state +
                "</span>" +
                (!busy && !paused && f.state === "Failed"
                  ? btn("one", "Retry", i)
                  : "") +
                "</div>",
            )
            .join("")
        : "";
      const frac =
        files.reduce(
          (n, f) =>
            n +
            (f.state === "Saved"
              ? 1
              : f.total
                ? Math.min(0.99, f.bytes / f.total)
                : 0),
          0,
        ) / (files.length || 1);
      return (
        '<article data-id="' +
        j.uid +
        '"><div class="row"><strong>' +
        escape(
          root.local ||
            root.name ||
            (root.folder ? "Drive folder" : "Drive file"),
        ) +
        '</strong><span class="tag ' +
        (failed ? "failed" : j.state === "Saved" ? "done" : "") +
        '">' +
        j.state +
        '</span></div><div class="meta">' +
        done +
        " / " +
        files.length +
        " files · " +
        (j.nodes.length - files.length) +
        (j.nodes.length - files.length === 1 ? " folder · " : " folders · ") +
        size(total) +
        (failed ? " · " + failed + " failed" : "") +
        " · " +
        escape(j.dir.name || "Selected folder") +
        '</div><progress max="1" ' +
        (j.state === "Scanning"
          ? ""
          : 'value="' + (j.state === "Saved" ? 1 : frac) + '"') +
        '></progress><div class="error">' +
        escape(j.warning || j.error) +
        '</div><div class="row">' +
        (busy
          ? btn("pause", "Pause")
          : paused
            ? btn("resume", "Resume")
            : (failed ? btn("retry", "Retry failed") : "") +
              (done ? btn("verify", "Verify saved files") : "")) +
        '<span class="push"></span>' +
        btn("details", detail ? "Hide files" : "View files") +
        "</div>" +
        (detail ? '<div class="detail">' + rows + "</div>" : "") +
        "</article>"
      );
    })
    .join("");
  const markup =
    html ||
    empty +
      "<strong>" +
      (tab ? "No matching transfers" : "No transfers yet") +
      "</strong><p>File progress and retries will appear here.</p></div>";
  if ($("#jobs").innerHTML !== markup) {
    $("#jobs").innerHTML = markup;
    if ($(".detail")) $(".detail").scrollTop = scroll;
  }
}
async function pick() {
  destination = await window.showDirectoryPicker({
    mode: "readwrite",
    id: "parcel",
  });
  render();
}
function report(e) {
  if (e.name !== "AbortError")
    warn(
      e.message || "Could not access this folder. Choose another destination.",
    );
}
$("#choose").onclick = () => pick().catch(report);
$("form").onsubmit = async (e) => {
  e.preventDefault();
  warn("");
  let f;
  try {
    f = parse(input.value.trim());
  } catch {
    return warn("Paste a public Google Drive file or folder link.");
  }
  try {
    if (!destination) await pick();
    if (
      (await destination.requestPermission({ mode: "readwrite" })) !== "granted"
    )
      return warn("Allow write access to your selected folder.");
    const j = {
      uid: crypto.randomUUID(),
      dir: destination,
      created: Date.now(),
      state: "Queued",
      nodes: [{ ...f, state: "Waiting", path: [], ancestors: [], bytes: 0 }],
    };
    jobs.unshift(j);
    input.value = "";
    $("nav button").click();
    await store(j);
    next();
  } catch (e) {
    report(e);
  }
};
$("#jobs").onclick = async (e) => {
  const action = e.target.dataset.action;
  if (!action) return;
  const j = jobs.find((x) => x.uid === e.target.closest("article").dataset.id);
  if (action === "details") {
    expanded = expanded === j.uid ? null : j.uid;
    return render();
  }
  if (action === "pause") {
    if (active === j) controller.abort();
    else {
      j.state = "Paused";
      await store(j);
      render();
    }
    return;
  }
  try {
    if ((await j.dir.requestPermission({ mode: "readwrite" })) !== "granted")
      return warn("Allow folder access to continue.");
    if (active === j || j.state === "Queued") return;
    if (action === "verify") j.verify = true;
    if (action === "retry" || action === "one")
      j.nodes.forEach((f, i) => {
        if (
          f.state === "Failed" &&
          (action === "retry" || i === Number(e.target.dataset.index))
        )
          f.state = "Waiting";
      });
    j.error = "";
    j.state = "Queued";
    await store(j);
    next();
  } catch (e) {
    report(e);
  }
};
$("#paste").onclick = async () => {
  try {
    input.value = await navigator.clipboard.readText();
  } catch {
    input.focus();
    warn("Paste your link into the field.");
  }
};
$("#clear").onclick = async () => {
  if (
    !active &&
    confirm("Remove transfer history? Your files will stay on disk.")
  ) {
    jobs = [];
    await store();
    render();
  }
};
$("#help").onclick = () => dialog.showModal();
$("#close").onclick = () => dialog.close();
document.querySelectorAll("nav button").forEach(
  (b, i) =>
    (b.onclick = () => {
      $("nav .selected").classList.remove("selected");
      b.classList.add("selected");
      tab = i;
      render();
    }),
);
setInterval(() => {
  if (dirty && !$("#jobs button:active")) render();
}, 350);
render();
restore();
