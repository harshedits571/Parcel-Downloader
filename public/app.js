const $ = (s) => document.querySelector(s),
  input = $("form textarea, form input"),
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
const MAX_ATTEMPTS = 3;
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
function driveUrl(f) {
  const id = encodeURIComponent(f.id);
  const rk = f.key ? "&resourcekey=" + encodeURIComponent(f.key) : "";
  if (f.folder) {
    return (
      "https://drive.google.com/drive/folders/" +
      id +
      (f.key ? "?resourcekey=" + encodeURIComponent(f.key) : "")
    );
  }
  if (f.type && f.ext) {
    return (
      "https://docs.google.com/" +
      encodeURIComponent(f.type) +
      "/d/" +
      id +
      "/export?format=" +
      encodeURIComponent(f.ext)
    );
  }
  return "https://drive.google.com/uc?export=download&id=" + id + rk;
}
let jobs = [],
  destination,
  active,
  controller,
  tab = 0,
  expanded,
  ready = false,
  dirty = false,
  toastTimer = null,
  maxParallel = 3,
  skipExisting = false,
  notifyEnabled = false,
  downloadOrder = "default",
  bandwidthCap = 0; // bytes/sec, 0 = unlimited
try {
  const saved = Number(localStorage.getItem("parcel-concurrency"));
  if ([1, 2, 3, 5].includes(saved)) maxParallel = saved;
  skipExisting = localStorage.getItem("parcel-skip-existing") === "1";
  notifyEnabled = localStorage.getItem("parcel-notify") === "1";
  const savedOrder = localStorage.getItem("parcel-order");
  if (
    ["default", "name-asc", "name-desc", "size-asc", "size-desc"].includes(
      savedOrder,
    )
  )
    downloadOrder = savedOrder;
  const savedCap = Number(localStorage.getItem("parcel-bw-cap"));
  if (Number.isFinite(savedCap) && savedCap >= 0) bandwidthCap = savedCap;
} catch {}

// Shared token-bucket bandwidth limiter across all parallel streams
let bwTokens = 0;
let bwLastTime = performance.now();
async function throttleBytes(bytes, signal) {
  if (!bandwidthCap || bytes <= 0) return;
  const now = performance.now();
  const elapsed = (now - bwLastTime) / 1000;
  bwLastTime = now;
  const maxBurst = Math.max(bandwidthCap, 262144);
  bwTokens = Math.min(maxBurst, bwTokens + elapsed * bandwidthCap);
  bwTokens -= bytes;
  if (bwTokens < 0) {
    const waitMs = Math.min(5000, (-bwTokens / bandwidthCap) * 1000);
    if (waitMs >= 10) await sleep(waitMs, signal);
  }
}

const fileTypeFilters = new Map();
const CATEGORY_LABELS = {
  all: "All types",
  video: "Videos",
  image: "Images",
  audio: "Audio",
  doc: "Docs & PDFs",
  archive: "Archives",
  other: "Other",
};
function fileCategory(f) {
  if (!f || f.folder) return "other";
  if (["document", "spreadsheets", "presentation", "drawings"].includes(f.type))
    return "doc";
  const name = (f.local || f.name || "").toLowerCase();
  if (/\.(mp4|mov|m4v|mkv|webm|avi|mxf|mts|m2ts|wmv|flv)$/.test(name))
    return "video";
  if (
    /\.(jpg|jpeg|png|webp|gif|heic|heif|raw|cr2|nef|arw|dng|tif|tiff|bmp|svg)$/.test(
      name,
    )
  )
    return "image";
  if (/\.(mp3|wav|flac|m4a|aac|ogg|opus|aiff)$/.test(name)) return "audio";
  if (
    /\.(pdf|doc|docx|xls|xlsx|ppt|pptx|csv|txt|md|rtf|odt|ods|odp)$/.test(name)
  )
    return "doc";
  if (/\.(zip|rar|7z|tar|gz|bz2|xz|iso)$/.test(name)) return "archive";
  return "other";
}
const cooldownControllers = new Map();
const fileLimits = new Map();
const FILE_PAGE_SIZE = 100;
function errorTipHtml(msg) {
  if (!msg) return "";
  if (/sign-in|permission|not shared|access denied|private/i.test(msg)) {
    return '<div class="error-tip">Tip: Open the folder in Google Drive → Share → set to <strong>Anyone with the link</strong>, then retry.</div>';
  }
  if (/quota|rate limit|too many/i.test(msg)) {
    return '<div class="error-tip">Tip: Google limits downloads per file/IP. Try switching Speed to <strong>Safe (2)</strong>, wait briefly, or open the file in a new tab.</div>';
  }
  if (/moved, deleted|no longer accessible/i.test(msg)) {
    return '<div class="error-tip">Tip: Click <strong>Change folder</strong> to select an existing local folder and retry.</div>';
  }
  return "";
}
function exportCsv(j) {
  const q = (v) => '"' + String(v ?? "").replaceAll('"', '""') + '"';
  const rows = [["Path", "Name", "Type", "Status", "Bytes", "Attempts", "Error", "Drive URL"].join(",")];
  for (const f of j.nodes) {
    rows.push(
      [
        q(f.path.join("/")),
        q(f.local || f.name || f.id),
        q(f.folder ? "Folder" : "File"),
        q(f.skipped ? "Skipped (exists)" : f.state),
        q(f.bytes || 0),
        q(f.attempts || 0),
        q(f.error || ""),
        q(driveUrl(f)),
      ].join(","),
    );
  }
  const blob = new Blob([rows.join("\r\n")], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  const base = clean(j.nodes[0]?.local || j.nodes[0]?.name || "parcel-report");
  a.download = base + "-report.csv";
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    URL.revokeObjectURL(a.href);
    a.remove();
  }, 1000);
  toast("CSV report downloaded");
}
function notifyComplete(j) {
  if (!notifyEnabled || typeof Notification === "undefined") return;
  if (Notification.permission !== "granted") return;
  const name = j.nodes[0]?.local || j.nodes[0]?.name || "Drive transfer";
  const failed = j.nodes.filter((f) => f.state === "Failed").length;
  try {
    new Notification(
      failed ? "Parcel finished with errors" : "Parcel download complete",
      {
        body: failed
          ? `${name}: ${failed} item(s) need attention.`
          : `${name} finished saving.`,
      },
    );
  } catch {}
}
async function scanOnlyJob(j) {
  j.state = "Scanning";
  active = j;
  controller = new AbortController();
  render();
  try {
    let isSingleFile = j.nodes.length === 1 && !j.nodes[0].folder;
    for (const f of j.nodes) {
      controller.signal.throwIfAborted();
      if (!f.folder || f.state !== "Waiting") continue;
      const { title, links, overflow } = await (
        await request(f, controller.signal)
      ).json();
      if (!f.name) f.name = title || f.id;
      const ancestors = [...f.ancestors, f.id];
      const children = [];
      for (const link of links || []) {
        let child;
        try {
          child = parse(link.href);
        } catch {
          continue;
        }
        if (ancestors.includes(child.id)) continue;
        child.name = link.name || child.id;
        child.path = [...f.path, f.name];
        child.ancestors = ancestors;
        child.state = "Waiting";
        child.bytes = 0;
        child.attempts = 0;
        children.push(child);
      }
      if (overflow)
        j.warning =
          "Google may have truncated this listing. Check the count against Drive.";
      const at = j.nodes.indexOf(f) + 1;
      j.nodes.splice(at, 0, ...children);
      f.state = "Saved";
    }
    j.state = "Ready";
    expanded = j.uid;
    toast(
      isSingleFile
        ? "Ready — click Open to download this file"
        : "Scan complete — open or copy links individually",
    );
  } catch (e) {
    j.state = "Needs attention";
    j.error = e.message || "Could not scan folder.";
  } finally {
    active = null;
    render();
  }
}
const fileFilters = new Map();
const fileQueries = new Map();
const fileControllers = new Map();
const speedTrack = new Map(); // key -> { bytes, time, bps }
const inFlight = new Set();
const supported =
  typeof window.showDirectoryPicker === "function" &&
  typeof AbortSignal.any === "function";
const warn = (t) => ($("#alert").textContent = t);
const escape = (s) =>
  String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
const attr = (s) => escape(s).replaceAll('"', "&quot;");
const size = (n) =>
  n >= 1073741824
    ? (n / 1073741824).toFixed(2) + " GB"
    : n >= 1048576
      ? (n / 1048576).toFixed(1) + " MB"
      : n >= 1024
        ? (n / 1024).toFixed(1) + " KB"
        : (n || 0) + " B";
const fmtSpeed = (bps) => (bps > 0 ? size(bps) + "/s" : "");
const fmtEta = (sec) => {
  if (!Number.isFinite(sec) || sec <= 0 || sec > 86400 * 7) return "";
  if (sec < 60) return Math.ceil(sec) + "s left";
  const m = Math.floor(sec / 60),
    s = Math.floor(sec % 60);
  if (m < 60) return m + "m " + s + "s left";
  const h = Math.floor(m / 60);
  return h + "h " + (m % 60) + "m left";
};
function toast(msg) {
  const el = $("#toast");
  if (!el) return;
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 2600);
}
async function copyText(text, label = "Copied link") {
  try {
    await navigator.clipboard.writeText(text);
    toast(label);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    toast(ok ? label : "Could not copy link");
  }
}
function recordSpeed(key, bytes) {
  const now = performance.now();
  const prev = speedTrack.get(key);
  if (!prev) {
    speedTrack.set(key, { bytes, time: now, bps: 0 });
    return 0;
  }
  const dt = (now - prev.time) / 1000;
  if (dt >= 0.35) {
    const delta = bytes - prev.bytes;
    const instant = delta > 0 ? delta / dt : 0;
    prev.bps = prev.bps ? prev.bps * 0.55 + instant * 0.45 : instant;
    prev.bytes = bytes;
    prev.time = now;
  }
  return prev.bps;
}
const getSpeed = (key) => {
  const rec = speedTrack.get(key);
  if (!rec) return 0;
  if (performance.now() - rec.time > 4000) return 0;
  return rec.bps;
};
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
async function deleteJobFromDb(uid) {
  try {
    const db = await database;
    const tx = db.transaction("jobs", "readwrite");
    tx.objectStore("jobs").delete(uid);
    await new Promise((r, e) => {
      tx.oncomplete = r;
      tx.onabort = e;
    });
  } catch {}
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
      for (const f of j.nodes)
        if (f.check) {
          f.bytes = savedBytes(f);
          delete f.assembly;
          delete f.retryAt;
        }
      // Old releases saved standard size warnings as generic failures.
      // A legacy message is a hint to refetch, never authority to submit.
      for (const f of j.nodes)
        if (
          !f.folder &&
          f.state === "Failed" &&
          f.error ===
            "Google cannot scan this file for viruses. Review it before downloading."
        )
          f.state = PENDING;
      if (
        j.state === "Needs attention" &&
        !j.nodes.some((f) => f.state === "Failed") &&
        j.nodes.some(awaiting)
      )
        j.state = PENDING;
      if (
        j.state === "Saved" &&
        j.nodes.some((f) => ["Waiting", "Paused"].includes(f.state))
      )
        j.state = "Paused";
      if (!["Saved", "Needs attention", PENDING].includes(j.state))
        j.state = "Paused";
      for (const f of j.nodes)
        if (["Saving", "Retrying"].includes(f.state)) {
          f.state = "Waiting";
          f.bytes = savedBytes(f);
          delete f.assembly;
          delete f.retryAt;
        }
    }
  } catch {
    warn("History unavailable. Keep this tab open.");
  }
  ready = true;
  render();
}
const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted)
      return reject(signal.reason || new DOMException("Aborted", "AbortError"));
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal.reason || new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });

// Only job-level consent is persistent. Google's form fields never enter IndexedDB.
const PENDING = "Awaiting approval";
const awaiting = (f) => f.state === PENDING;
const reviews = new WeakMap(),
  approvals = new WeakMap(),
  owner = new WeakMap();
const enabled = (j) =>
  !!j &&
  typeof j.uid === "string" &&
  j.sizeConsent?.uid === j.uid &&
  j.sizeConsent?.scope === "size-only";
function grant(j) {
  j.sizeConsent = { uid: j.uid, scope: "size-only", time: Date.now() };
}
const pendingCount = (j) => j.nodes.filter(awaiting).length;
function validReview(problem, f, status) {
  const form = problem?.review;
  return (
    !f.folder &&
    !f.type &&
    status === 409 &&
    form?.kind === "size-only" &&
    form.id === f.id &&
    typeof form.label === "string" &&
    typeof form.confirm === "string" &&
    typeof form.uuid === "string" &&
    $valid.test(form.confirm) &&
    $valid.test(form.uuid)
  );
}
const pumps = new WeakMap();
function wake(j) {
  if (active !== j || !["Scanning", "Saving"].includes(j.state))
    j.state = "Queued";
  else {
    j.wake = true;
    pumps.get(j)?.();
  }
  dirty = true;
}
function batchNotice(j) {
  const count = pendingCount(j);
  if (j.state === "Saved") return "";
  if (enabled(j))
    return (
      '<div class="batch-bar enabled"><span>Large files approved for this transfer</span>' +
      btn("batch-off", "Turn off") +
      "</div>"
    );
  if (!count && !["Saving", "Scanning", "Queued", "Paused"].includes(j.state))
    return "";
  return (
    '<div class="batch-bar"><span><b>' +
    (count ? count + " awaiting approval" : "Large file approvals") +
    "</b><small>Only Google’s file-size warnings, including subfolders.</small></span>" +
    btn("batch", "Approve large files") +
    "</div>"
  );
}
function openBatch(j) {
  const dlg = $("#batch-dialog");
  const root = j.nodes[0];
  $("#batch-source").textContent =
    (root.local || root.name || root.id) +
    " · " +
    pendingCount(j) +
    " awaiting approval";
  $("#batch-cancel").onclick = () => dlg.close();
  $("#batch-accept").onclick = async () => {
    if (!dlg.open || !jobs.includes(j) || j.state === "Saved") return;
    dlg.close();
    try {
      if ((await j.dir.requestPermission({ mode: "readwrite" })) !== "granted")
        return warn("Allow access to your destination first.");
      if (!jobs.includes(j) || j.state === "Saved") return;
      grant(j);
      let count = 0;
      for (const f of j.nodes) {
        if (!awaiting(f)) continue;
        // Restored jobs have no cached form and must obtain one from Google.
        const form = reviews.get(f);
        if (form?.id === f.id && form.kind === "size-only")
          approvals.set(f, form);
        else approvals.delete(f);
        reviews.delete(f);
        f.state = "Waiting";
        f.error = "";
        f.attempts = 0;
        count++;
      }
      if (count && j.state !== "Paused") wake(j);
      await store(j);
      next();
      toast(
        j.state === "Paused"
          ? "Large files approved. Resume when ready."
          : "Large files approved for this transfer",
      );
    } catch (e) {
      report(e);
    }
  };
  dlg.showModal();
}
async function request(f, signal, offset = null, limit = 4194304) {
  const submitted = approvals.get(f);
  const r = await fetch(f.folder ? "/listing" : "/media", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      id: f.id,
      key: f.key,
      type: f.type,
      approval: submitted,
      offset,
      ...(offset !== null ? { limit } : {}),
    }),
    signal:
      offset === null
        ? signal
        : AbortSignal.any([signal, AbortSignal.timeout(120000)]),
    cache: "no-store",
  });
  if (!r.ok) {
    const problem = await r.json().catch(() => null);

    if (validReview(problem, f, r.status)) {
      approvals.delete(f);
      if (submitted) {
        reviews.delete(f);
        throw permanent(
          "Google repeated its warning after confirmation. Open in new tab to check Drive or import the original.",
        );
      }
      if (!f.name && problem.review.label)
        f.name = problem.review.label.replace(/\s*\([^()]+\)\s*$/, "").trim();
      // Always auto-submit Google's size-only confirmation once (malware/abuse/
      // quota/permission warnings are still strictly blocked on the server).
      signal.throwIfAborted();
      approvals.set(f, problem.review);
      return request(f, signal, offset);
    }
    if (r.status < 500 && r.status !== 429) {
      reviews.delete(f);
      approvals.delete(f);
    }
    const msg = problem?.error || "Service unavailable (" + r.status + ")";
    const retryAfterHeader = Number(r.headers.get("retry-after"));
    const rateLimited =
      r.status === 429 || /rate limit|too many|download quota/i.test(msg);
    const retryAfter =
      Number.isFinite(retryAfterHeader) && retryAfterHeader > 0
        ? Math.min(300, retryAfterHeader)
        : rateLimited
          ? 20
          : 0;
    throw Object.assign(Error(msg), {
      permanent: !rateLimited && r.status < 500,
      rateLimited,
      retryAfter,
    });
  }
  reviews.delete(f);
  if (!f.folder) {
    const mime = r.headers.get("content-type") || "";
    if (
      !r.body ||
      /html|application\/json/i.test(mime) ||
      r.redirected ||
      (!r.headers.has("x-parcel-file") &&
        !/^(video\/|application\/octet-stream)/i.test(mime))
    ) {
      await r.body?.cancel();
      throw Error(
        "Parcel received " +
          (mime.split(";")[0] || "an unmarked response") +
          " instead of file data (HTTP " +
          r.status +
          "). Retry or check Drive.",
      );
    }
  }
  return r;
}
const video = (f) =>
  /\.(mov|mp4|m4v|webm|mkv|avi|mxf|mts|m2ts)$/i.test(
    (f.name || f.local || "").trim(),
  );
const permanent = (message) =>
  Object.assign(Error(message), { permanent: true });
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
    child.attempts = 0;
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
async function saveFile(j, f, signal, original = null) {
  f.bytes = savedBytes(f);
  delete f.assembly;
  delete f.retryAt;
  speedTrack.delete(f);
  if (!original && skipExisting && j.dir) {
    try {
      const targetDir = await parent(j, f);
      const candidateName = clean(f.local || f.name || "");
      if (candidateName && candidateName !== "_") {
        const existingHandle = await targetDir.getFileHandle(candidateName);
        const existingFile = await existingHandle.getFile();
        if (
          existingFile.size > 0 &&
          (f.total == null || existingFile.size === f.total)
        ) {
          f.local = candidateName;
          f.bytes = existingFile.size;
          f.total = existingFile.size;
          f.modified = existingFile.lastModified;
          f.state = "Saved";
          f.skipped = true;
          f.error = "";
          f.userPaused = false;
          dirty = true;
          return;
        }
      }
    } catch {}
  }
  const r = original
    ? new Response(original.stream(), {
        headers: { "x-parcel-length": String(original.size) },
      })
    : await download(j, f, signal);
  const len = r.headers.get("x-parcel-length");
  f.total = len === null ? null : Number(len);
  const dir = await parent(j, f);
  if (!f.name)
    f.name = decodeURIComponent(r.headers.get("x-parcel-name") || "") || f.id;
  let written = 0;
  const assembling = !original && !!f.check;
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
      throw Object.assign(
        Error(
          "Received HTML or empty data instead of the original. No file saved.",
        ),
        { permanent: true },
      );
    if (
      /\.(mp4|mov|m4v)$/i.test(f.name || "") &&
      !validAtom(firstBytes(prefix))
    ) {
      throw permanent(
        "No valid MP4 or QuickTime header. Check the original in Drive.",
      );
    }
    signal.throwIfAborted();
    file = await allocate(j, dir, f);
    if ((await file.getFile()).size)
      throw Error("Destination changed. Retry to save a separate copy.");
    writer = await file.createWritable({ mode: "exclusive" });
    const WRITE_BUFFER_SIZE = 2 * 1024 * 1024;
    let buf = new Uint8Array(WRITE_BUFFER_SIZE);
    let bufLen = 0;
    const flushBuf = async () => {
      if (!bufLen) return;
      signal.throwIfAborted();
      await writer.write(buf.subarray(0, bufLen));
      bufLen = 0;
    };
    const write = async (chunk) => {
      signal.throwIfAborted();
      if (!original) await throttleBytes(chunk.length, signal);
      written += chunk.length;
      if (!assembling) {
        f.bytes = written;
        recordSpeed(f, f.bytes);
      }
      dirty = true;
      let offset = 0;
      while (offset < chunk.length) {
        const space = WRITE_BUFFER_SIZE - bufLen;
        const copy = Math.min(space, chunk.length - offset);
        buf.set(chunk.subarray(offset, offset + copy), bufLen);
        bufLen += copy;
        offset += copy;
        if (bufLen === WRITE_BUFFER_SIZE) {
          await flushBuf();
        }
      }
    };
    for (const part of prefix) await write(part);
    prefix = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      await write(value);
    }
    await flushBuf();
    buf = null;
    if (f.total != null && written !== f.total)
      throw Error("Incomplete file. Retry download.");
    signal.throwIfAborted();
    await writer.close();
    writer = null;
    const result = await file.getFile();
    f.bytes = written;
    if (result.size !== written) throw Error("Saved size mismatch");
    f.modified = result.lastModified;
    f.hash = await digest(result);
    f.state = "Saved";
    f.error = "";
    f.userPaused = false;
    f.imported = !!original;
    reviews.delete(f);
    approvals.delete(f);
    if (f.check) await discardParts(j, f);
  } finally {
    speedTrack.delete(f);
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
function firstBytes(parts) {
  const out = new Uint8Array(16);
  let at = 0;
  for (const chunk of parts) {
    const n = Math.min(chunk.length, 16 - at);
    out.set(chunk.subarray(0, n), at);
    at += n;
    if (at === 16) break;
  }
  return out;
}
function validAtom(a) {
  return (
    a.length >= 8 &&
    /^(ftyp|moov|free|wide|mdat|skip|pnot|uuid|styp|sidx|moof|junk)$/.test(
      String.fromCharCode(...a.slice(4, 8)),
    )
  );
}
// Check the outer container without loading a large movie into memory.
async function validateOriginal(file, f) {
  if (!file.size) throw Error("The selected file is empty.");
  const name = (f.name || f.local).normalize("NFC").toLowerCase();
  const actual = file.name.normalize("NFC").toLowerCase();
  if (actual !== name && actual.replace(/ \(\d+\)(?=\.[^.]+$)/, "") !== name)
    throw Error(
      "Choose the downloaded original named " + (f.name || f.local) + ".",
    );
  if (f.total > 0 && file.size !== f.total)
    throw Error("Size does not match Drive. Select the complete original.");
  if (!/\.(mov|mp4|m4v)$/.test(name)) return;
  let pos = 0,
    hasMovie = false,
    hasMedia = false;
  for (let i = 0; pos < file.size && i < 100000; i++) {
    const a = new Uint8Array(await file.slice(pos, pos + 16).arrayBuffer());
    if (a.length < 8 || (!pos && !validAtom(a)))
      throw Error("Invalid video header. Select the original movie.");
    const v = new DataView(a.buffer),
      type = String.fromCharCode(...a.slice(4, 8));
    let length = v.getUint32(0),
      header = 8;
    if (length === 1) {
      if (a.length < 16) throw Error("Truncated video.");
      length = Number(v.getBigUint64(8));
      header = 16;
    } else if (!length) length = file.size - pos;
    if (
      length < header ||
      !Number.isSafeInteger(length) ||
      pos + length > file.size
    )
      throw Error("The selected movie is incomplete.");
    if (type === "moov" && length > header) hasMovie = true;
    if (type === "mdat" && length > header) hasMedia = true;
    pos += length;
  }
  if (!hasMovie || !hasMedia || pos !== file.size)
    throw Error("Movie metadata or media data is missing.");
}
async function importOriginal(j, f, file) {
  if (
    !file ||
    active ||
    !jobs.includes(j) ||
    j.state === "Queued" ||
    (f.state !== "Failed" && !awaiting(f))
  )
    return;
  const previous = { ...f },
    oldState = j.state;
  try {
    active = j;
    controller = new AbortController();
    j.state = "Saving";
    f.state = "Saving";
    f.error = "";
    dirty = true;
    if ((await j.dir.requestPermission({ mode: "readwrite" })) !== "granted")
      throw Error("Allow access to the original destination.");
    await validateOriginal(file, f);
    await saveFile(j, f, controller.signal, file);
    f.attempts = 0;
    j.state = j.nodes.every((x) => x.state === "Saved") ? "Saved" : oldState;
    toast("Imported " + file.name + " from this device");
  } catch (e) {
    Object.assign(f, previous);
    j.state = oldState;
    f.error =
      e.name === "AbortError"
        ? "Import paused. Select the original again."
        : e.message;
    toast(f.error);
  } finally {
    await store(j);
    active = null;
    next();
  }
}
async function processNode(j, f, jobSignal) {
  owner.set(f, j);
  const fileCtrl = new AbortController();
  const onJobAbort = () => fileCtrl.abort(jobSignal.reason);
  jobSignal.addEventListener("abort", onJobAbort, { once: true });
  fileControllers.set(f, fileCtrl);
  inFlight.add(f);
  const signal = fileCtrl.signal;
  try {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      signal.throwIfAborted();
      f.state = "Saving";
      f.attempts = attempt + 1;
      f.error = "";
      dirty = true;
      try {
        if (f.folder) await scanFolder(j, f, signal);
        else await saveFile(j, f, signal);
        break;
      } catch (e) {
        if (jobSignal.aborted) {
          f.state = f.userPaused ? "Paused" : "Waiting";
          f.bytes = savedBytes(f);
          delete f.assembly;
          delete f.retryAt;
          throw e;
        }
        if (fileCtrl.signal.aborted && f.userPaused) {
          f.state = "Paused";
          f.bytes = savedBytes(f);
          delete f.assembly;
          delete f.retryAt;
          f.error = "";
          break;
        }
        if (
          e.permanent ||
          attempt === MAX_ATTEMPTS - 1 ||
          e instanceof DOMException
        ) {
          f.state = e.needsApproval ? PENDING : "Failed";
          if (e instanceof DOMException && e.name === "NotFoundError") {
            f.error =
              'Destination folder "' +
              (j.dir?.name || "selected folder") +
              '" was moved, deleted, or rejected this path. Click Change folder to pick a valid subfolder and retry.';
            j.missingDir = true;
          } else {
            f.error = e.message || "Download failed";
          }
          f.bytes = savedBytes(f);
          delete f.assembly;
          delete f.retryAt;
          break;
        }
        f.state = "Retrying";
        f.error = e.message || "Temporary error";
        const waitMs = e.rateLimited
          ? Math.max(5000, (e.retryAfter || 20) * 1000)
          : 700 * (attempt + 1);
        if (e.rateLimited) {
          j.cooldownUntil = Math.max(j.cooldownUntil || 0, Date.now() + waitMs);
          j.cooldownMsg = e.message || "Google rate limit reached";
          const cdCtrl = new AbortController();
          cooldownControllers.set(j.uid, cdCtrl);
          const linked = AbortSignal.any([signal, cdCtrl.signal]);
          dirty = true;
          try {
            await sleep(waitMs, linked);
          } catch {
            if (signal.aborted) {
              f.state = f.userPaused ? "Paused" : "Waiting";
              f.bytes = savedBytes(f);
              delete f.assembly;
              delete f.retryAt;
              throw e;
            }
          } finally {
            cooldownControllers.delete(j.uid);
            if ((j.cooldownUntil || 0) <= Date.now()) {
              j.cooldownUntil = 0;
              j.cooldownMsg = "";
            }
          }
          continue;
        }
        dirty = true;
        try {
          await sleep(700 * (attempt + 1), signal);
        } catch {
          if (jobSignal.aborted) {
            f.state = f.userPaused ? "Paused" : "Waiting";
            f.bytes = savedBytes(f);
            delete f.assembly;
            delete f.retryAt;
            throw e;
          }
          if (f.userPaused) {
            f.state = "Paused";
            f.bytes = savedBytes(f);
            delete f.assembly;
            delete f.retryAt;
            f.error = "";
            break;
          }
        }
      }
    }
  } finally {
    jobSignal.removeEventListener("abort", onJobAbort);
    fileControllers.delete(f);
    inFlight.delete(f);
    speedTrack.delete(f);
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
      f.bytes = savedBytes(f);
      delete f.assembly;
      delete f.retryAt;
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
      const pickNext = () => {
        const candidates = j.nodes.filter(
          (f) => !f.folder && f.state === "Waiting" && !inFlight.has(f),
        );
        if (!candidates.length || downloadOrder === "default")
          return candidates[0];
        candidates.sort((a, b) => {
          if (downloadOrder === "name-asc" || downloadOrder === "name-desc") {
            const na = (a.local || a.name || a.id).toLowerCase();
            const nb = (b.local || b.name || b.id).toLowerCase();
            return downloadOrder === "name-asc"
              ? na.localeCompare(nb)
              : nb.localeCompare(na);
          }
          const sa = a.total ?? (a.bytes > 0 ? a.bytes : null);
          const sb = b.total ?? (b.bytes > 0 ? b.bytes : null);
          if (sa === null && sb === null) return 0;
          if (sa === null) return 1;
          if (sb === null) return -1;
          return downloadOrder === "size-asc" ? sa - sb : sb - sa;
        });
        return candidates[0];
      };
      // Keep available slots usable when warnings are approved while another
      // file is still downloading. Finish only after all active writes settle.
      const slots = Math.max(1, Math.min(5, maxParallel));
      await new Promise((resolve, reject) => {
        let running = 0,
          error = null;
        function pump() {
          while (!signal.aborted && !error && running < slots) {
            const item = pickNext();
            if (!item) break;
            running++;
            processNode(j, item, signal)
              .catch((e) => {
                error = e;
              })
              .finally(() => {
                running--;
                pump();
              });
          }
          if (!running) {
            pumps.delete(j);
            if (error) reject(error);
            else resolve();
          }
        }
        pumps.set(j, pump);
        pump();
      });
    }
    signal.throwIfAborted();
    const hasFailed = j.nodes.some((f) => f.state === "Failed");
    const hasPaused = j.nodes.some((f) => f.state === "Paused");
    const hasWaiting = j.nodes.some((f) => f.state === "Waiting");
    j.state = hasFailed
      ? "Needs attention"
      : hasPaused || hasWaiting
        ? "Paused"
        : j.nodes.some(awaiting)
          ? PENDING
          : "Saved";
    if (j.wake && j.nodes.some((f) => f.state === "Waiting"))
      j.state = "Queued";
    delete j.wake;
    if (["Saved", "Needs attention"].includes(j.state)) notifyComplete(j);
  } catch (e) {
    j.state = "Paused";
    j.error = signal.aborted ? "" : e.message;
    for (const f of j.nodes)
      if (["Retrying", "Saving"].includes(f.state)) {
        f.state = f.userPaused ? "Paused" : "Waiting";
        f.bytes = savedBytes(f);
        delete f.assembly;
        delete f.retryAt;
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
const btn = (action, title, index = "", cls = "") =>
  '<button data-action="' +
  action +
  '" data-index="' +
  index +
  '"' +
  (cls ? ' class="' + cls + '"' : "") +
  ">" +
  title +
  "</button>";
function jobProgressStats(j) {
  const files = j.nodes.filter((f) => !f.folder);
  const done = files.filter((f) => f.state === "Saved").length;
  const failed = j.nodes.filter((f) => f.state === "Failed").length;
  const pausedFiles = files.filter((f) => f.state === "Paused").length;
  const waiting = files.filter((f) => f.state === "Waiting").length;
  const activeFiles = files.filter((f) =>
    ["Saving", "Retrying"].includes(f.state),
  );
  const downloaded = files.reduce((n, f) => n + (f.bytes || 0), 0);
  const knownTotal = files.reduce(
    (n, f) =>
      n + (f.total != null ? f.total : f.state === "Saved" ? f.bytes : 0),
    0,
  );
  const allTotalsKnown =
    files.length > 0 &&
    files.every((f) => f.total != null || f.state === "Saved");
  const bps = activeFiles.reduce((n, f) => n + getSpeed(f), 0);
  const remainingBytes =
    allTotalsKnown && knownTotal > downloaded ? knownTotal - downloaded : 0;
  const eta =
    !failed &&
    !j.nodes.some(awaiting) &&
    !pausedFiles &&
    bps > 0 &&
    remainingBytes > 0
      ? remainingBytes / bps
      : 0;
  const frac =
    allTotalsKnown && knownTotal
      ? downloaded / knownTotal
      : files.reduce(
          (n, f) =>
            n +
            (f.state === "Saved"
              ? 1
              : f.total
                ? Math.min(0.99, (f.bytes || 0) / f.total)
                : 0),
          0,
        ) / (files.length || 1);
  const pct =
    j.state === "Saved" && !waiting && !pausedFiles && !failed
      ? 100
      : Math.min(99, Math.round(frac * 100));
  return {
    files,
    done,
    failed,
    pausedFiles,
    waiting,
    activeFiles,
    downloaded,
    knownTotal,
    allTotalsKnown,
    bps,
    eta,
    frac,
    pct,
  };
}
function renderFileList(j, busy, jobPaused) {
  const filter = fileFilters.get(j.uid) || "all";
  const typeFilter = fileTypeFilters.get(j.uid) || "all";
  const query = (fileQueries.get(j.uid) || "").trim().toLowerCase();
  const matches = j.nodes
    .map((f, i) => ({ f, i }))
    .filter(({ f }) => {
      if (filter === "active" && !["Saving", "Retrying"].includes(f.state))
        return false;
      if (filter === "waiting" && f.state !== "Waiting") return false;
      if (filter === "paused" && f.state !== "Paused") return false;
      if (filter === "approval" && !awaiting(f)) return false;
      if (filter === "failed" && f.state !== "Failed") return false;
      if (filter === "saved" && f.state !== "Saved") return false;
      if (typeFilter !== "all" && (f.folder || fileCategory(f) !== typeFilter))
        return false;
      if (query) {
        const hay = [...f.path, f.local || "", f.name || "", f.id]
          .join(" / ")
          .toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    });
  if (!matches.length)
    return '<div class="file-empty">No files match this filter.</div>';
  const limit = fileLimits.get(j.uid) || FILE_PAGE_SIZE;
  const visible = matches.slice(0, limit);
  const remaining = matches.length - visible.length;
  const rowsHtml = visible
    .map(({ f, i }) => {
      const url = driveUrl(f);
      const isActiveFile = ["Saving", "Retrying"].includes(f.state);
      const isFailed = f.state === "Failed";
      const needs = awaiting(f);
      const isPausedFile = f.state === "Paused";
      const isWaiting = f.state === "Waiting";
      const filePct =
        f.state === "Saved"
          ? 100
          : f.total
            ? Math.min(99, Math.round(((f.bytes || 0) / f.total) * 100))
            : null;
      const spd = isActiveFile ? getSpeed(f) : 0;
      const fEta =
        spd > 0 && f.total != null && f.total > f.bytes
          ? fmtEta((f.total - f.bytes) / spd)
          : "";
      const label =
        f.state === "Retrying"
          ? "Retrying " + (f.attempts || 1) + "/" + MAX_ATTEMPTS
          : f.state;
      const tagCls = needs
        ? "pending"
        : isFailed
          ? "failed"
          : f.state === "Saved"
            ? "done"
            : f.state === "Retrying"
              ? "retrying"
              : isPausedFile
                ? "paused"
                : isActiveFile
                  ? "saving"
                  : "";
      const metaParts = f.folder
        ? ["Folder"]
        : [
            size(f.bytes || 0) +
              (f.total != null ? " of " + size(f.total) : ""),
          ];
      if (
        !f.folder &&
        filePct !== null &&
        f.state !== "Saved" &&
        f.state !== "Waiting"
      )
        metaParts.push(filePct + "%");
      if (spd > 0) metaParts.push(fmtSpeed(spd));
      if (fEta) metaParts.push(fEta);
      if (f.imported) metaParts.push("Imported locally");
      if (f.skipped) metaParts.push("Skipped (already on disk)");
      if (f.local && f.name && f.name !== f.local)
        metaParts.push("Drive: " + f.name);
      if (f.check) metaParts.push(size(savedBytes(f)) + " checkpointed");
      const fileActions = [];
      if (needs && !reviews.has(f) && !busy)
        fileActions.push(btn("reload-warning", "Refresh warning", i));
      if (needs && reviews.has(f))
        fileActions.push(btn("review", "Review warning", i, "important"));
      if (!busy && f.check) fileActions.push(btn("restart", "Restart file", i));
      if (!f.folder) {
        if (busy && (isActiveFile || isWaiting))
          fileActions.push(btn("pause-one", "Pause", i));
        else if (isPausedFile) fileActions.push(btn("resume-one", "Resume", i));
        if (isFailed && !busy && !reviews.has(f))
          fileActions.push(btn("one", "Retry", i));
        if ((isFailed || needs) && !busy && (f.name || f.local))
          fileActions.push(btn("import", "Import original", i));
      } else if (isFailed) {
        fileActions.push(btn("one", "Retry", i));
      }
      fileActions.push(
        '<a class="link-btn' +
          (isFailed ? " fallback" : "") +
          '" href="' +
          attr(url) +
          '" target="_blank" rel="noopener noreferrer">' +
          (isFailed || needs ? "Open in new tab" : "Open") +
          "</a>",
      );
      fileActions.push(btn("copy-one", "Copy", i));
      return (
        '<div class="file"><div class="file-info"><div class="file-name">' +
        escape([...f.path, f.local || f.name || f.id].join(" / ")) +
        (f.folder ? " /" : "") +
        '</div><span class="file-meta">' +
        escape(metaParts.join(" · ")) +
        "</span>" +
        (isActiveFile && !f.folder
          ? '<progress class="file-bar" max="1" ' +
            (f.total ? 'value="' + (f.bytes || 0) / f.total + '"' : "") +
            "></progress>"
          : "") +
        (f.error
          ? '<small class="error">' +
            escape(f.error) +
            (isFailed && f.attempts ? " (tried " + f.attempts + "×)" : "") +
            "</small>"
          : "") +
        '</div><span class="tag ' +
        tagCls +
        '">' +
        label +
        '</span><div class="file-actions">' +
        fileActions.join("") +
        "</div></div>"
      );
    })
    .join("");
  if (remaining > 0) {
    return (
      rowsHtml +
      '<div class="file-empty" style="display:flex;align-items:center;justify-content:center;gap:10px;flex-wrap:wrap">' +
      "<span>Showing " +
      visible.length +
      " of " +
      matches.length +
      " items</span>" +
      btn("show-more", "Show " + Math.min(FILE_PAGE_SIZE, remaining) + " more") +
      btn("show-all", "Show all (" + matches.length + ")") +
      "</div>"
    );
  }
  return rowsHtml;
}
function renderFileToolbar(j) {
  const filter = fileFilters.get(j.uid) || "all";
  const query = fileQueries.get(j.uid) || "";
  const counts = {
    all: j.nodes.length,
    active: j.nodes.filter((f) => ["Saving", "Retrying"].includes(f.state))
      .length,
    waiting: j.nodes.filter((f) => f.state === "Waiting").length,
    paused: j.nodes.filter((f) => f.state === "Paused").length,
    approval: pendingCount(j),
    failed: j.nodes.filter((f) => f.state === "Failed").length,
    saved: j.nodes.filter((f) => f.state === "Saved").length,
  };
  const chips = [
    ["all", "All"],
    ["active", "Active"],
    ["waiting", "Waiting"],
    ["paused", "Paused"],
    ["approval", PENDING],
    ["failed", "Failed"],
    ["saved", "Saved"],
  ]
    .filter(([k]) => k === "all" || counts[k] > 0 || filter === k)
    .map(
      ([k, label]) =>
        '<button type="button" class="chip' +
        (filter === k ? " selected" : "") +
        '" data-action="filter-file" data-filter="' +
        k +
        '">' +
        label +
        " (" +
        counts[k] +
        ")</button>",
    )
    .join("");
  const typeFilter = fileTypeFilters.get(j.uid) || "all";
  const typeOptions = Object.entries(CATEGORY_LABELS)
    .map(
      ([k, label]) =>
        '<option value="' +
        k +
        '"' +
        (typeFilter === k ? " selected" : "") +
        ">" +
        label +
        "</option>",
    )
    .join("");
  return (
    '<div class="file-toolbar"><div class="chips">' +
    chips +
    '</div><select class="file-type-filter" aria-label="Filter by file type">' +
    typeOptions +
    '</select><input type="search" class="file-search" placeholder="Filter files..." aria-label="Filter files" value="' +
    attr(query) +
    '" /></div>'
  );
}
function updateLiveStatus() {
  const el = $("#status");
  if (!el) return;
  if (!active) {
    document.title = "Parcel · Drive downloads";
    const failedTotal = jobs.reduce(
      (n, j) => n + j.nodes.filter((f) => f.state === "Failed").length,
      0,
    );
    const waitingApproval = jobs.reduce((n, j) => n + pendingCount(j), 0);
    el.textContent = waitingApproval
      ? waitingApproval + " awaiting approval"
      : failedTotal
        ? failedTotal + " failed file" + (failedTotal === 1 ? "" : "s")
        : jobs.length
          ? jobs.some((j) => j.state === "Paused")
            ? "Paused"
            : "All caught up"
          : "";
    return;
  }
  const s = jobProgressStats(active);
  const parts = [s.activeFiles.length + " active"];
  if (s.bps > 0) parts.push(fmtSpeed(s.bps));
  if (s.eta > 0) parts.push(fmtEta(s.eta));
  el.textContent = parts.join(" · ");
  const titleBits = [active.state === "Scanning" ? "Scanning" : s.pct + "%"];
  if (s.bps > 0) titleBits.push(fmtSpeed(s.bps));
  document.title = titleBits.join(" · ") + " — Parcel";
}
function updatePanel(node, html) {
  if (node.rendered === html) return;
  const target = document.activeElement;
  const key =
    node.contains(target) && target.dataset.action ? target.dataset : null;
  const id = key && target.closest("[data-id]")?.dataset.id;
  node.rendered = html;
  node.innerHTML = html;
  if (key)
    Array.from(node.querySelectorAll("button"))
      .find(
        (b) =>
          b.dataset.action === key.action &&
          b.dataset.index === key.index &&
          b.closest("[data-id]")?.dataset.id === id,
      )
      ?.focus({ preventScroll: true });
}
function monitor() {
  const panel = $("#monitor");
  const j =
    active ||
    jobs.find((x) => x.state === "Paused") ||
    jobs.find((x) => x.state === "Needs attention" || x.state === PENDING);
  panel.hidden = !j;
  document.body.classList.toggle("tracking", !!j);
  if (!j) return;
  const s = jobProgressStats(j),
    root = j.nodes[0],
    scanning = j.state === "Scanning",
    paused = j.state === "Paused";
  const live = active === j;
  const pending = j.nodes.filter(awaiting);
  const show = live
    ? [...s.activeFiles, ...s.files.filter((f) => f.state === "Paused")].slice(
        0,
        5,
      )
    : s.files
        .filter(
          (f) =>
            awaiting(f) ||
            f.state === "Failed" ||
            f.state === "Paused" ||
            f.state === "Waiting",
        )
        .slice(0, 3);
  const stats = [
    ["Files saved", s.done + " / " + s.files.length],
    [
      "Transferred",
      size(s.downloaded) + (s.allTotalsKnown ? " / " + size(s.knownTotal) : ""),
    ],
    ["Speed", s.bps ? fmtSpeed(s.bps) : "—"],
    [
      "Time left",
      s.eta
        ? fmtEta(s.eta).replace(" left", "")
        : live && !s.allTotalsKnown
          ? "Unknown"
          : "—",
    ],
  ];
  const phase = scanning
    ? "Reading folders"
    : paused
      ? "Paused"
      : j.state === "Saving"
        ? show.length && show.every((f) => f.assembly != null)
          ? "Assembling"
          : "Downloading"
        : j.state;
  const current = show
    .map((f) => {
      const ix = j.nodes.indexOf(f),
        speed = getSpeed(f),
        building = f.assembly != null;
      const bytes = building ? f.assembly : f.bytes;
      const pct = f.total
        ? Math.min(99, Math.round((100 * bytes) / f.total))
        : null;
      const remain =
        speed && f.total > bytes ? fmtEta((f.total - bytes) / speed) : "";
      const label = building
        ? "Assembling"
        : f.retryAt > Date.now()
          ? "Retrying"
          : f.state === "Saving"
            ? fmtSpeed(speed) || "Connecting"
            : f.state;
      return (
        '<div class="stream"><div class="stream-type">' +
        escape(
          (f.name || "").match(/\.([a-z0-9]{1,5})$/i)?.[1].toUpperCase() ||
            "FILE",
        ) +
        '</div><div class="stream-info"><strong title="' +
        attr([...f.path, f.name || f.id].join(" / ")) +
        '">' +
        escape(f.local || f.name || f.id) +
        "</strong><span>" +
        [label, size(bytes) + (f.total ? " of " + size(f.total) : ""), remain]
          .filter(Boolean)
          .join(" · ") +
        '</span></div><div class="stream-meter">' +
        (pct === null
          ? ""
          : '<progress aria-label="File progress" max="100" value="' +
            pct +
            '"></progress>' +
            pct +
            "%") +
        "</div>" +
        (awaiting(f) && !reviews.has(f)
          ? btn("reload-warning", "Refresh warning", ix)
          : reviews.has(f)
            ? btn("review", "Review warning", ix)
            : live && f.state !== "Paused"
              ? btn("pause-one", "Pause", ix)
              : f.state === "Failed"
                ? btn("one", "Retry", ix)
                : btn("resume-one", "Resume", ix)) +
        "</div>"
      );
    })
    .join("");
  const controls = live
    ? btn("pause", "Pause transfer")
    : paused
      ? btn("resume", "Resume transfer")
      : pending.length
        ? btn("view-approval", "View pending")
        : btn("view-failed", "Show failed");
  const checkpoint = j.nodes.filter((f) => f.check);
  const parts = checkpoint.reduce((n, f) => n + savedBytes(f), 0);
  const help = checkpoint.length
    ? '<div class="storage">' +
      size(parts) +
      " checkpointed · Keep Parcel-parts folders until complete. Allow up to twice the file size on disk.</div>"
    : "";
  const notice = batchNotice(j);
  panel.dataset.job = j.uid;
  updatePanel(
    panel,
    '<div data-id="' +
      j.uid +
      '"><div class="screen"><div class="row heading"><div><div class="phase">' +
      escape(phase) +
      " &nbsp;·&nbsp; " +
      s.activeFiles.length +
      " active &nbsp;·&nbsp; " +
      s.waiting +
      " waiting" +
      (s.failed ? " &nbsp;·&nbsp; " + s.failed + " failed" : "") +
      "</div><h2>" +
      escape(
        root.local ||
          root.name ||
          (root.folder ? "Drive folder" : "Drive file"),
      ) +
      "</h2></div>" +
      controls +
      '</div><div class="meter"><progress aria-label="Transfer progress" max="1" ' +
      (scanning ? "" : 'value="' + s.frac + '"') +
      "></progress><strong>" +
      (scanning ? "…" : s.pct + "%") +
      '</strong></div><div class="metrics">' +
      stats
        .map(([k, v]) => "<div><span>" + k + "</span><b>" + v + "</b></div>")
        .join("") +
      "</div></div>" +
      notice +
      current +
      help +
      "</div>",
  );
}
$("#monitor").onclick = (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  if (["view-failed", "view-approval"].includes(b.dataset.action)) {
    const id = b.closest("[data-id]").dataset.id;
    $("nav button").click();
    expanded = id;
    fileFilters.set(
      id,
      b.dataset.action === "view-approval" ? "approval" : "failed",
    );
    render();
    document
      .querySelector('#jobs article[data-id="' + id + '"]')
      ?.scrollIntoView({ block: "start" });
  } else $("#jobs").onclick({ target: b });
};
function render() {
  dirty = false;
  $("#count").textContent = jobs.length;
  $("#location").textContent = destination
    ? destination.name || "Selected folder"
    : "Select once for this session";
  $("#start").disabled = !ready;
  $("#choose").disabled = !supported;
  $("#unsupported").hidden = supported;
  $("#clear").disabled = !!active || !jobs.length;
  const sel = $("#concurrency");
  if (sel) sel.value = String(maxParallel);
  const orderEl = $("#download-order");
  if (orderEl) orderEl.value = downloadOrder;
  const capEl = $("#bandwidth-cap");
  if (capEl) capEl.value = String(bandwidthCap);
  const skipEl = $("#skip-existing");
  if (skipEl) skipEl.checked = skipExisting;
  const notifyEl = $("#notify-toggle");
  if (notifyEl) {
    notifyEl.textContent = notifyEnabled ? "Notify: On" : "Notify: Off";
    notifyEl.classList.toggle("on", notifyEnabled);
  }
  updateLiveStatus();
  monitor();
  const searchFocused = document.activeElement?.matches(".file-search");
  if (searchFocused && expanded) {
    const art = $('#jobs article[data-id="' + expanded + '"]');
    if (art) {
      const j = jobs.find((x) => x.uid === expanded);
      if (j) {
        const busy = active === j || j.state === "Queued";
        const paused = j.state === "Paused";
        const s = jobProgressStats(j);
        const list = art.querySelector(".detail");
        if (list) {
          const sc = list.scrollTop;
          list.innerHTML = renderFileList(j, busy, paused);
          list.scrollTop = sc;
        }
        const pctEl = art.querySelector(".pct");
        if (pctEl)
          pctEl.textContent = j.state === "Scanning" ? "…" : s.pct + "%";
        const prog = art.querySelector(".progress-wrap progress");
        if (prog && j.state !== "Scanning")
          prog.value = j.state === "Saved" ? 1 : s.frac;
        return;
      }
    }
  }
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
          j.state === "Needs attention" || j.state === PENDING,
          j.state === "Saved",
        ][tab]
      )
        return "";
      const s = jobProgressStats(j);
      const detail = expanded === j.uid;
      const tagCls = s.failed
        ? "failed"
        : j.state === "Saved"
          ? "done"
          : paused
            ? "paused"
            : busy
              ? j.state.toLowerCase()
              : "";
      const metaBits = [
        s.done + " / " + s.files.length + " files",
        j.nodes.length -
          s.files.length +
          (j.nodes.length - s.files.length === 1 ? " folder" : " folders"),
        size(s.downloaded) +
          (s.allTotalsKnown && s.knownTotal > 0
            ? " / " + size(s.knownTotal)
            : ""),
      ];
      if (s.activeFiles.length) metaBits.push(s.activeFiles.length + " active");
      if (s.pausedFiles) metaBits.push(s.pausedFiles + " paused");
      if (pendingCount(j))
        metaBits.push(pendingCount(j) + " awaiting approval");
      if (s.failed) metaBits.push(s.failed + " failed");
      metaBits.push(j.dir ? j.dir.name || "Selected folder" : "Link-only mode");
      return (
        '<article class="' +
        (j === active ? "current" : "") +
        '" data-id="' +
        j.uid +
        '"><div class="row"><strong>' +
        escape(
          root.local ||
            root.name ||
            (root.folder ? "Drive folder" : "Drive file"),
        ) +
        "</strong>" +
        (s.bps > 0
          ? '<span class="speed-pill">' +
            fmtSpeed(s.bps) +
            (s.eta > 0 ? " · " + fmtEta(s.eta) : "") +
            "</span>"
          : "") +
        '<span class="tag ' +
        tagCls +
        '">' +
        j.state +
        '</span></div><div class="meta">' +
        escape(metaBits.join(" · ")) +
        '</div><div class="progress-wrap"><progress max="1" ' +
        (j.state === "Scanning"
          ? ""
          : 'value="' + (j.state === "Saved" ? 1 : s.frac) + '"') +
        '></progress><span class="pct">' +
        (j.state === "Scanning" ? "…" : s.pct + "%") +
        "</span></div>" +
        (j.warning || j.error
          ? '<div class="error">' + escape(j.warning || j.error) + "</div>" +
            errorTipHtml(j.warning || j.error)
          : "") +
        (j.cooldownUntil && j.cooldownUntil > Date.now()
          ? '<div class="cooldown-bar"><span>' +
            escape(j.cooldownMsg || "Google rate limit") +
            " — retrying in " +
            Math.max(1, Math.ceil((j.cooldownUntil - Date.now()) / 1000)) +
            's</span>' +
            btn("retry-now", "Retry now") +
            "</div>"
          : "") +
        ($("#monitor").hidden || $("#monitor").dataset.job !== j.uid
          ? batchNotice(j)
          : "") +
        (s.failed
          ? '<div class="fail-banner"><span><strong>' +
            s.failed +
            " item" +
            (s.failed === 1 ? "" : "s") +
            " failed.</strong> Retry or open the link" +
            (s.failed === 1 ? "" : "s") +
            ' in a new tab to review Google’s response. Use Import original after downloading.</span><span class="push"></span>' +
            btn("copy-failed", "Copy failed links") +
            (!detail ? btn("view-failed", "Show failed") : "") +
            "</div>"
          : "") +
        '<div class="row job-actions">' +
        (j.dir
          ? busy
            ? btn("pause", "Pause")
            : paused || s.waiting > 0 || s.pausedFiles > 0
              ? btn("resume", "Resume")
              : ""
          : "") +
        (!busy && s.failed ? btn("retry", "Retry failed") : "") +
        (!busy && j.dir ? btn("change-dir", "Change folder") : "") +
        (!busy && s.done && j.dir ? btn("verify", "Verify saved files") : "") +
        (j.nodes.length ? btn("export-csv", "Export CSV") : "") +
        (!busy ? btn("remove", "Remove", "", "danger") : "") +
        '<span class="push"></span>' +
        btn(
          "details",
          detail ? "Hide files" : "View files (" + j.nodes.length + ")",
        ) +
        "</div>" +
        (detail
          ? renderFileToolbar(j) +
            '<div class="detail">' +
            renderFileList(j, busy, paused) +
            "</div>"
          : "") +
        "</article>"
      );
    })
    .join("");
  const markup =
    html ||
    empty +
      "<strong>" +
      (tab ? "No matching transfers" : "No transfers yet") +
      "</strong><p>File progress, pause/resume, and retries will appear here.</p></div>";
  if ($("#jobs").rendered !== markup) {
    updatePanel($("#jobs"), markup);
    if ($(".detail")) $(".detail").scrollTop = scroll;
  }
}
async function pick() {
  destination = await window.showDirectoryPicker({
    mode: "readwrite",
    id: "parcel",
    startIn: "downloads",
  });
  render();
}
function report(e) {
  if (e.name === "AbortError") return;
  if (
    e.name === "SecurityError" ||
    /system files|not allowed to open|cannot open this folder/i.test(
      e.message || "",
    )
  ) {
    return warn(
      "That folder is protected by your browser. Click Choose folder, create a new subfolder (e.g. Downloads\\Parcel), and select that subfolder instead.",
    );
  }
  warn(
    e.message || "Could not access this folder. Choose another destination.",
  );
}
$("#choose").onclick = () => pick().catch(report);
$("#concurrency").onchange = (e) => {
  const val = Number(e.target.value);
  if ([1, 2, 3, 5].includes(val)) {
    maxParallel = val;
    try {
      localStorage.setItem("parcel-concurrency", String(val));
    } catch {}
    toast("Parallel downloads set to " + val + " (applies to next start)");
  }
};
$("form").onsubmit = async (e) => {
  e.preventDefault();
  warn("");
  const rawLinks = input.value
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!rawLinks.length)
    return warn("Paste a public Google Drive file or folder link.");
  const parsed = [];
  const invalid = [];
  for (const raw of rawLinks) {
    try {
      parsed.push(parse(raw));
    } catch {
      invalid.push(raw);
    }
  }
  if (!parsed.length)
    return warn("Paste a public Google Drive file or folder link.");
  if (invalid.length)
    toast("Skipped " + invalid.length + " invalid link(s)");

  // Fallback for Firefox, Safari & Mobile: scan public links without folder picker
  if (!supported) {
    for (const f of parsed) {
      const j = {
        uid: crypto.randomUUID(),
        dir: null,
        created: Date.now(),
        state: "Queued",
        nodes: [
          {
            ...f,
            state: "Waiting",
            path: [],
            ancestors: [],
            bytes: 0,
            attempts: 0,
          },
        ],
      };
      jobs.unshift(j);
      input.value = "";
      $("nav button").click();
      await scanOnlyJob(j);
    }
    return;
  }

  try {
    if (!destination) await pick();
    if (
      (await destination.requestPermission({ mode: "readwrite" })) !== "granted"
    )
      return warn("Allow write access to your selected folder.");
    let resumedCount = 0;
    let queuedCount = 0;
    for (const f of parsed) {
      const existing = jobs.find(
        (x) =>
          x.nodes[0]?.id === f.id &&
          x.nodes.some((n) => ["Waiting", "Paused", "Failed"].includes(n.state)),
      );
      if (existing && active !== existing) {
        existing.dir = destination;
        existing.error = "";
        existing.missingDir = false;
        for (const n of existing.nodes) {
          if (n.state === "Paused" || n.state === "Failed") {
            n.state = "Waiting";
            n.error = "";
            n.attempts = 0;
            n.userPaused = false;
          }
        }
        if ($("#batch-next").checked) grant(existing);
        existing.state = "Queued";
        await store(existing);
        resumedCount++;
        continue;
      }
      const j = {
        uid: crypto.randomUUID(),
        dir: destination,
        created: Date.now(),
        state: "Queued",
        nodes: [
          {
            ...f,
            state: "Waiting",
            path: [],
            ancestors: [],
            bytes: 0,
            attempts: 0,
          },
        ],
      };
      if ($("#batch-next").checked) grant(j);
      jobs.unshift(j);
      await store(j);
      queuedCount++;
    }
    input.value = "";
    $("nav button").click();
    if (resumedCount && !queuedCount)
      toast(
        resumedCount === 1
          ? "Resuming existing transfer — saved files kept"
          : "Resumed " + resumedCount + " existing transfers",
      );
    else if (queuedCount > 1) toast("Queued " + queuedCount + " transfers");
    next();
  } catch (e) {
    report(e);
  }
};
$("#jobs").oninput = (e) => {
  if (!e.target.matches(".file-search")) return;
  const art = e.target.closest("article");
  const j = jobs.find((x) => x.uid === art?.dataset.id);
  if (!j) return;
  fileQueries.set(j.uid, e.target.value);
  const busy = active === j || j.state === "Queued";
  const paused = j.state === "Paused";
  const list = art.querySelector(".detail");
  if (list) list.innerHTML = renderFileList(j, busy, paused);
};
$("#jobs").onclick = async (e) => {
  const action = e.target.dataset.action;
  if (!action) return;
  const j = jobs.find(
    (x) => x.uid === e.target.closest("[data-id]")?.dataset.id,
  );
  if (!j) return;
  if (action === "show-more") {
    fileLimits.set(j.uid, (fileLimits.get(j.uid) || FILE_PAGE_SIZE) + FILE_PAGE_SIZE);
    return render();
  }
  if (action === "show-all") {
    fileLimits.set(j.uid, j.nodes.length + 1);
    return render();
  }
  if (action === "export-csv") return exportCsv(j);
  if (action === "retry-now") {
    j.cooldownUntil = 0;
    j.cooldownMsg = "";
    cooldownControllers.get(j.uid)?.abort();
    toast("Retrying now...");
    render();
    return;
  }
  if (action === "batch") return openBatch(j);
  if (action === "batch-off") {
    delete j.sizeConsent;
    for (const f of j.nodes) if (!inFlight.has(f)) approvals.delete(f);
    await store(j);
    render();
    toast("Future warnings will need approval");
    return;
  }
  if (action === "reload-warning") {
    const f = j.nodes[Number(e.target.dataset.index)];
    if (!f || !awaiting(f)) return;
    if ((await j.dir.requestPermission({ mode: "readwrite" })) !== "granted")
      return warn("Allow folder access first.");
    f.state = "Waiting";
    f.error = "";
    wake(j);
    await store(j);
    next();
    return;
  }
  if (action === "review") {
    const f = j.nodes[Number(e.target.dataset.index)],
      form = reviews.get(f);
    if (!form) return;
    const dlg = $("#review");
    $("#review-file").textContent = form.label || f.name || f.id;
    $("#trust").checked = false;
    $("#approve").disabled = true;
    $("#trust").onchange = () =>
      ($("#approve").disabled = !$("#trust").checked);
    $("#cancel-review").onclick = () => dlg.close();
    $("#approve").onclick = async () => {
      if (!$("#trust").checked || !dlg.open || reviews.get(f) !== form) return;
      dlg.close();
      try {
        if (
          (await j.dir.requestPermission({ mode: "readwrite" })) !== "granted"
        )
          return warn("Allow access to the destination folder.");
        approvals.set(f, form);
        reviews.delete(f);
        f.error = "";
        f.state = "Waiting";
        f.userPaused = false;
        wake(j);
        await store(j);
        next();
      } catch (err) {
        report(err);
      }
    };
    dlg.showModal();
    return;
  }
  if (action === "restart") {
    const f = j.nodes[Number(e.target.dataset.index)];
    if (
      !f.check ||
      active === j ||
      !confirm(
        "Discard only this file’s temporary parts and download it from the beginning?",
      )
    )
      return;
    if ((await j.dir.requestPermission({ mode: "readwrite" })) !== "granted")
      return warn("Allow folder access first.");
    f.bytes = 0;
    f.state = "Waiting";
    f.error = "";
    f.userPaused = false;
    await discardParts(j, f);
    j.state = "Queued";
    await store(j);
    next();
    return;
  }
  if (action === "details") {
    expanded = expanded === j.uid ? null : j.uid;
    return render();
  }
  if (action === "view-failed") {
    expanded = j.uid;
    fileFilters.set(j.uid, "failed");
    return render();
  }
  if (action === "filter-file") {
    fileFilters.set(j.uid, e.target.dataset.filter || "all");
    return render();
  }
  if (action === "import") {
    const f = j.nodes[Number(e.target.dataset.index)];
    if (active) return toast("Pause active transfers before importing.");
    if (!f || f.folder || (f.state !== "Failed" && !awaiting(f))) return;
    const picker = document.createElement("input");
    picker.type = "file";
    picker.onchange = () => importOriginal(j, f, picker.files[0]);
    picker.click();
    return;
  }
  if (action === "copy-one") {
    const f = j.nodes[Number(e.target.dataset.index)];
    if (f) await copyText(driveUrl(f), "File link copied");
    return;
  }
  if (action === "copy-failed") {
    const links = j.nodes
      .filter((f) => f.state === "Failed")
      .map((f) => driveUrl(f));
    if (links.length)
      await copyText(
        links.join("\n"),
        "Copied " +
          links.length +
          " failed link" +
          (links.length === 1 ? "" : "s"),
      );
    return;
  }
  if (action === "change-dir") {
    if (active === j || j.state === "Queued") return;
    try {
      const nextDir = await window.showDirectoryPicker({
        mode: "readwrite",
        id: "parcel",
        startIn: "downloads",
      });
      if (!(await j.dir.isSameEntry(nextDir)) && j.nodes.some((f) => f.check)) {
        if (
          !confirm(
            "Temporary parts remain in the old destination. Restart unfinished files in the new folder?",
          )
        )
          return;
        for (const f of j.nodes)
          if (f.check) {
            delete f.check;
            f.bytes = 0;
          }
      }
      j.dir = nextDir;
      j.missingDir = false;
      j.error = "";
      destination = nextDir;
      for (const f of j.nodes) {
        if (f.state === "Failed") {
          f.state = "Waiting";
          f.error = "";
          f.attempts = 0;
          f.userPaused = false;
        }
      }
      j.state = "Queued";
      await store(j);
      toast("Folder updated — retrying");
      next();
    } catch (err) {
      report(err);
    }
    return;
  }
  if (action === "remove") {
    if (active === j || j.state === "Queued") return;
    if (
      confirm(
        "Remove this transfer from history? Saved files and any Parcel-parts folders stay on disk.",
      )
    ) {
      jobs = jobs.filter((x) => x.uid !== j.uid);
      if (expanded === j.uid) expanded = null;
      await deleteJobFromDb(j.uid);
      toast("Removed from history");
      render();
    }
    return;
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
  if (action === "pause-one") {
    const f = j.nodes[Number(e.target.dataset.index)];
    if (!f || f.folder) return;
    f.userPaused = true;
    const fc = fileControllers.get(f);
    if (fc) {
      fc.abort();
    } else if (f.state === "Saving" && active === j) {
      controller.abort();
    } else if (f.state === "Waiting") {
      f.state = "Paused";
      await store(j);
    }
    toast("Paused " + (f.local || f.name || "file"));
    render();
    return;
  }
  if (action === "resume-one") {
    const f = j.nodes[Number(e.target.dataset.index)];
    if (!f || f.folder) return;
    try {
      if ((await j.dir.requestPermission({ mode: "readwrite" })) !== "granted")
        return warn("Allow folder access to continue.");
      f.userPaused = false;
      f.state = "Waiting";
      f.error = "";
      pumps.get(j)?.();
      if (active !== j && j.state !== "Queued") {
        j.state = "Queued";
        j.error = "";
        await store(j);
        next();
      } else {
        await store(j);
        render();
      }
      toast("Resumed " + (f.local || f.name || "file"));
    } catch (err) {
      report(err);
    }
    return;
  }
  try {
    if ((await j.dir.requestPermission({ mode: "readwrite" })) !== "granted")
      return warn("Allow folder access to continue.");
    if (active === j || j.state === "Queued") return;
    if (action === "verify") j.verify = true;
    if (action === "resume") {
      j.nodes.forEach((f) => {
        if (f.state === "Paused") {
          f.state = "Waiting";
          f.userPaused = false;
        }
      });
    }
    if (action === "retry" || action === "one") {
      j.nodes.forEach((f, i) => {
        if (
          f.state === "Failed" &&
          (action === "retry" || i === Number(e.target.dataset.index))
        ) {
          f.state = "Waiting";
          f.error = "";
          f.attempts = 0;
          f.userPaused = false;
        }
      });
      toast(action === "retry" ? "Retrying failed items" : "Retrying item");
    }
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
    resetChangedLink();
  } catch {
    input.focus();
    warn("Paste your link into the field.");
  }
};
$("#clear").onclick = async () => {
  if (
    !active &&
    confirm(
      "Remove transfer history? Files and any Parcel-parts folders stay on disk.",
    )
  ) {
    jobs = [];
    expanded = null;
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
  if ((dirty || active) && !$("button:active")) render();
}, 350);
$("#batch-next").checked = true;
let approvedInput = "";
$("#batch-next").onchange = () => (approvedInput = input.value.trim());
function resetChangedLink() {}
input.addEventListener("input", resetChangedLink);
// Theme toggle (respects saved preference, else OS preference)
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  const btnEl = $("#theme-toggle");
  if (btnEl) btnEl.textContent = theme === "dark" ? "Light mode" : "Dark mode";
}
try {
  const savedTheme = localStorage.getItem("parcel-theme");
  const prefersDark = window.matchMedia?.("(prefers-color-scheme: dark)").matches;
  applyTheme(savedTheme || (prefersDark ? "dark" : "light"));
} catch {
  applyTheme("light");
}
$("#theme-toggle")?.addEventListener("click", () => {
  const nextTheme =
    document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  applyTheme(nextTheme);
  try {
    localStorage.setItem("parcel-theme", nextTheme);
  } catch {}
});

$("#skip-existing")?.addEventListener("change", (e) => {
  skipExisting = !!e.target.checked;
  try {
    localStorage.setItem("parcel-skip-existing", skipExisting ? "1" : "0");
  } catch {}
  toast(skipExisting ? "Will skip existing files" : "Will keep numbered copies");
});

$("#notify-toggle")?.addEventListener("click", async () => {
  if (typeof Notification === "undefined")
    return toast("Notifications aren't supported in this browser");
  if (!notifyEnabled) {
    const perm =
      Notification.permission === "granted"
        ? "granted"
        : await Notification.requestPermission();
    if (perm !== "granted") {
      toast("Allow notifications in your browser settings");
      return;
    }
    notifyEnabled = true;
    toast("Notifications enabled");
  } else {
    notifyEnabled = false;
    toast("Notifications disabled");
  }
  try {
    localStorage.setItem("parcel-notify", notifyEnabled ? "1" : "0");
  } catch {}
  render();
});

// Prefill from ?url= query parameter (never auto-starts)
try {
  const prefill = new URLSearchParams(location.search).get("url");
  if (prefill && !input.value) input.value = prefill;
} catch {}

// Enter submits form in textarea (Shift+Enter adds newline for multiple links)
input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    $("form").requestSubmit();
  }
});

$("#download-order")?.addEventListener("change", (e) => {
  const val = e.target.value;
  if (
    ["default", "name-asc", "name-desc", "size-asc", "size-desc"].includes(val)
  ) {
    downloadOrder = val;
    try {
      localStorage.setItem("parcel-order", val);
    } catch {}
    toast("Order set to " + e.target.options[e.target.selectedIndex].text);
  }
});

$("#bandwidth-cap")?.addEventListener("change", (e) => {
  const val = Number(e.target.value);
  if (Number.isFinite(val) && val >= 0) {
    bandwidthCap = val;
    bwTokens = 0;
    bwLastTime = performance.now();
    try {
      localStorage.setItem("parcel-bw-cap", String(val));
    } catch {}
    toast(
      val === 0
        ? "Bandwidth limit removed"
        : "Bandwidth limited to " + size(val) + "/s",
    );
  }
});

$("#jobs").addEventListener("change", (e) => {
  if (!e.target.matches(".file-type-filter")) return;
  const art = e.target.closest("article");
  const j = jobs.find((x) => x.uid === art?.dataset.id);
  if (!j) return;
  fileTypeFilters.set(j.uid, e.target.value || "all");
  const busy = active === j || j.state === "Queued";
  const paused = j.state === "Paused";
  const list = art.querySelector(".detail");
  if (list) list.innerHTML = renderFileList(j, busy, paused);
});

// Preview & Select Before Downloading
let previewState = null; // { title, root, nodes: [{ ...node, selected }], typeFilter, query }
const previewDlg = $("#preview-dialog");

function previewMatches() {
  if (!previewState) return [];
  const tf = previewState.typeFilter;
  const q = previewState.query.trim().toLowerCase();
  return previewState.nodes.filter((f) => {
    if (f.folder) return false;
    if (tf !== "all" && fileCategory(f) !== tf) return false;
    if (q) {
      const hay = [...f.path, f.name || f.id].join(" / ").toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function renderPreview() {
  if (!previewState) return;
  const allFiles = previewState.nodes.filter((f) => !f.folder);
  const selectedCount = allFiles.filter((f) => f.selected).length;
  const visible = previewMatches();
  $("#preview-summary").textContent =
    (previewState.title || "Drive folder") +
    " · " +
    allFiles.length +
    " file" +
    (allFiles.length === 1 ? "" : "s");
  $("#preview-selected-count").textContent =
    selectedCount + " of " + allFiles.length + " selected";
  const dlBtn = $("#preview-download");
  if (dlBtn) {
    dlBtn.textContent = "Download selected (" + selectedCount + ")";
    dlBtn.disabled = selectedCount === 0 || !supported;
  }

  const counts = { all: allFiles.length };
  for (const f of allFiles) {
    const c = fileCategory(f);
    counts[c] = (counts[c] || 0) + 1;
  }
  $("#preview-types").innerHTML = Object.entries(CATEGORY_LABELS)
    .filter(([k]) => k === "all" || counts[k] > 0)
    .map(
      ([k, label]) =>
        '<button type="button" class="chip' +
        (previewState.typeFilter === k ? " selected" : "") +
        '" data-ptype="' +
        k +
        '">' +
        label +
        " (" +
        (counts[k] || 0) +
        ")</button>",
    )
    .join("");

  if (!visible.length) {
    $("#preview-list").innerHTML =
      '<div class="file-empty">No files match this filter.</div>';
    return;
  }
  $("#preview-list").innerHTML = visible
    .slice(0, 500)
    .map((f) => {
      const idx = previewState.nodes.indexOf(f);
      const cat = fileCategory(f);
      return (
        '<label class="preview-row"><input type="checkbox" data-pidx="' +
        idx +
        '"' +
        (f.selected ? " checked" : "") +
        ' /><span class="preview-path">' +
        escape([...f.path, f.name || f.id].join(" / ")) +
        '</span><span class="preview-cat">' +
        cat +
        "</span></label>"
      );
    })
    .join(
      visible.length > 500
        ? ""
        : "",
    ) +
    (visible.length > 500
      ? '<div class="file-empty">Showing first 500 of ' +
        visible.length +
        " matching files (all matching files are still selectable via Select visible).</div>"
      : "");
}

async function openPreview() {
  warn("");
  const rawLinks = input.value
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!rawLinks.length)
    return warn("Paste a public Google Drive file or folder link to preview.");
  const parsed = [];
  for (const raw of rawLinks) {
    try {
      parsed.push(parse(raw));
    } catch {}
  }
  if (!parsed.length)
    return warn("Paste a public Google Drive file or folder link to preview.");

  const btnEl = $("#preview-btn");
  const prevLabel = btnEl.textContent;
  btnEl.disabled = true;
  btnEl.textContent = "Scanning...";
  try {
    const nodes = [];
    let title = "";
    const queue = parsed.map((f) => ({
      ...f,
      state: "Waiting",
      path: [],
      ancestors: [],
      bytes: 0,
      attempts: 0,
      selected: true,
    }));
    const abortCtrl = new AbortController();
    while (queue.length) {
      const f = queue.shift();
      nodes.push(f);
      if (!f.folder) continue;
      const { title: folderTitle, links, overflow } = await (
        await request(f, abortCtrl.signal)
      ).json();
      if (!f.name) f.name = folderTitle || f.id;
      f.local = clean(f.name);
      if (!title) title = f.local;
      f.state = "Saved";
      if (overflow)
        warn("Listing may be truncated by Google. Compare count with Drive.");
      const ancestors = [...f.ancestors, f.id];
      const names = new Set();
      for (const link of links || []) {
        let child;
        try {
          child = parse(link.href);
        } catch {
          continue;
        }
        if (ancestors.includes(child.id)) continue;
        child.name = link.name || child.id;
        if (child.ext && !child.name.toLowerCase().endsWith("." + child.ext))
          child.name += "." + child.ext;
        child.path = [...f.path, f.local];
        child.ancestors = ancestors;
        child.state = "Waiting";
        child.bytes = 0;
        child.attempts = 0;
        child.selected = true;
        plan(child, names);
        child.planned = true;
        queue.push(child);
      }
    }
    previewState = {
      title: title || parsed[0].id,
      nodes,
      typeFilter: "all",
      query: "",
    };
    $("#preview-search").value = "";
    renderPreview();
    previewDlg.showModal();
  } catch (e) {
    warn(e.message || "Could not preview this link.");
  } finally {
    btnEl.disabled = false;
    btnEl.textContent = prevLabel;
  }
}

$("#preview-btn")?.addEventListener("click", openPreview);
$("#preview-close")?.addEventListener("click", () => previewDlg.close());
$("#preview-cancel")?.addEventListener("click", () => previewDlg.close());
$("#preview-search")?.addEventListener("input", (e) => {
  if (!previewState) return;
  previewState.query = e.target.value;
  renderPreview();
});
$("#preview-types")?.addEventListener("click", (e) => {
  const t = e.target.closest("button[data-ptype]")?.dataset.ptype;
  if (!t || !previewState) return;
  previewState.typeFilter = t;
  renderPreview();
});
$("#preview-list")?.addEventListener("change", (e) => {
  const idx = e.target.dataset.pidx;
  if (idx === undefined || !previewState) return;
  const f = previewState.nodes[Number(idx)];
  if (f) f.selected = !!e.target.checked;
  renderPreview();
});
$("#preview-select-all")?.addEventListener("click", () => {
  if (!previewState) return;
  for (const f of previewMatches()) f.selected = true;
  renderPreview();
});
$("#preview-select-none")?.addEventListener("click", () => {
  if (!previewState) return;
  for (const f of previewMatches()) f.selected = false;
  renderPreview();
});
$("#preview-download")?.addEventListener("click", async () => {
  if (!previewState || !supported) return;
  const selectedNodes = previewState.nodes.filter(
    (f) => f.folder || f.selected,
  );
  const selectedFiles = selectedNodes.filter((f) => !f.folder);
  if (!selectedFiles.length) return;
  try {
    if (!destination) await pick();
    if (
      (await destination.requestPermission({ mode: "readwrite" })) !== "granted"
    )
      return warn("Allow write access to your selected folder.");
    for (const n of selectedNodes) delete n.selected;
    const j = {
      uid: crypto.randomUUID(),
      dir: destination,
      created: Date.now(),
      state: "Queued",
      nodes: selectedNodes,
    };
    if ($("#batch-next").checked) grant(j);
    jobs.unshift(j);
    previewDlg.close();
    previewState = null;
    input.value = "";
    $("nav button").click();
    await store(j);
    toast(
      "Queued " +
        selectedFiles.length +
        " selected file" +
        (selectedFiles.length === 1 ? "" : "s"),
    );
    next();
  } catch (e) {
    report(e);
  }
});

// Prevent accidentally closing the tab while a transfer is actively running
window.addEventListener("beforeunload", (e) => {
  if (active) {
    e.preventDefault();
    e.returnValue = "";
  }
});

// Auto-pause on offline and auto-resume when connection returns
window.addEventListener("offline", () => {
  if (active) {
    active.waitingForNetwork = true;
    active.error = "Internet disconnected. Will resume automatically when back online.";
    controller?.abort();
    toast("Offline — paused until connection returns");
  }
});
window.addEventListener("online", async () => {
  const pausedForNet = jobs.filter((j) => j.waitingForNetwork);
  if (!pausedForNet.length) return;
  for (const j of pausedForNet) {
    j.waitingForNetwork = false;
    j.error = "";
    j.state = "Queued";
    await store(j);
  }
  toast("Back online — resuming transfer");
  next();
});

render();
restore();
