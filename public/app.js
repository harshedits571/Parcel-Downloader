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
  const view = folder
    ? "https://drive.google.com/drive/folders/" + id
    : "https://drive.google.com/open?id=" + id;
  const target = ext
    ? "https://docs.google.com/" +
      type +
      "/d/" +
      id +
      "/export" +
      (type === "presentation" || type === "drawings"
        ? "/" + ext
        : "?format=" + ext)
    : "https://drive.google.com/uc?export=download&id=" + id;
  const withKey = (s) =>
    s + (key ? (s.includes("?") ? "&" : "?") + "resourcekey=" + key : "");
  return { id, key, folder, view: withKey(view), target: withKey(target) };
}
const escape = (s) =>
  String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
let jobs = [],
  tab = 0;
try {
  jobs = JSON.parse(localStorage.parcel || "[]");
} catch {}
for (const j of jobs) if (j.status === "Scanning") j.status = "Paused";
const runners = new Map();
function save() {
  try {
    localStorage.parcel = JSON.stringify(jobs);
  } catch {
    $("#alert").textContent = "Browser storage full. Keep this tab open.";
  }
  render();
}
function render() {
  $("#count").textContent = jobs.length;
  const html = jobs
    .map((j, i) => {
      if (tab === 1 && !j.folder) return "";
      const rows = j.files
        .map((f, k) => {
          if ((tab === 2 && f.sent) || (tab === 3 && !f.sent)) return "";
          return (
            '<div class="file row"><div>' +
            escape(f.name) +
            '</div><span class="tag">' +
            (f.sent ? "Requested" : "Ready") +
            '</span><button data-file="' +
            k +
            '">' +
            (f.sent ? "Retry" : "Download") +
            "</button></div>"
          );
        })
        .join("");
      if (tab >= 2 && !rows) return "";
      return (
        '<article data-job="' +
        i +
        '"><div class="row"><strong>' +
        escape(j.name) +
        '</strong><a target="_blank" rel="noopener noreferrer" href="' +
        escape(j.view) +
        '">Open in Drive</a>' +
        (j.todo.length
          ? "<button data-run>" +
            ({ Scanning: "Pause", Paused: "Resume" }[j.status] ||
              "Retry scan") +
            "</button>"
          : "") +
        "</div>" +
        (j.folder
          ? '<p class="meta">' +
            escape(j.status) +
            " · " +
            j.files.length +
            " files · Check Drive for unlisted items.</p>"
          : "") +
        j.skipped
          .map(
            (x) =>
              '<p class="error">No public listing for <a target="_blank" rel="noreferrer" href="' +
              escape(x.view) +
              '">' +
              escape(x.name) +
              "</a>. Open in Drive and paste individual links.</p>",
          )
          .join("") +
        rows +
        "</article>"
      );
    })
    .join("");
  $("#jobs").innerHTML =
    html ||
    empty +
      "<strong>" +
      (tab ? "No matching items" : "No transfers yet") +
      "</strong><p>Your public Drive links will appear here.</p></div>";
}
function send(j, f) {
  window.open(f.target, "_blank", "noopener,noreferrer");
  f.sent = true;
  save();
}
async function scan(j) {
  const c = new AbortController();
  runners.set(j, c);
  j.status = "Scanning";
  save();
  try {
    while (j.todo.length) {
      const x = j.todo[0];
      const res = await fetch("/listing", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: x.id, key: x.key }),
        signal: c.signal,
      });
      if (!res.ok) throw Error();
      const { links } = await res.json();
      c.signal.throwIfAborted();
      let valid = 0;
      for (const l of links) {
        let f;
        try {
          f = parse(l.href);
        } catch {
          continue;
        }
        if (f.id === x.id) continue;
        valid++;
        if (j.seen.includes(f.id)) continue;
        j.seen.push(f.id);
        f.name = x.name + " / " + (l.name.trim().slice(0, 240) || f.id);
        if (f.folder) j.todo.push(f);
        else j.files.push(f);
      }
      if (!valid) j.skipped.push(x);
      j.todo.shift();
      save();
    }
    j.status = j.skipped.length ? "Listing incomplete" : "Public listing read";
  } catch {
    j.status = c.signal.aborted
      ? "Paused"
      : "Listing unavailable. Open in Drive or retry";
  } finally {
    runners.delete(j);
    save();
  }
}
$("form").onsubmit = (e) => {
  e.preventDefault();
  $("#alert").textContent = "";
  let f;
  try {
    f = parse(input.value.trim());
  } catch {
    $("#alert").textContent = "Paste a valid Google Drive file or folder link.";
    return;
  }
  f.name = (f.folder ? "Folder " : "File ") + f.id.slice(0, 12);
  const j = {
    name: f.folder ? f.name : "Public file",
    view: f.view,
    folder: f.folder,
    seen: [f.id],
    files: f.folder ? [] : [f],
    todo: f.folder ? [f] : [],
    skipped: [],
  };
  jobs.unshift(j);
  input.value = "";
  $("nav button").click();
  if (f.folder) scan(j);
  else send(j, f);
};
$("#jobs").onclick = (e) => {
  const j = jobs[e.target.closest("article")?.dataset.job];
  if (!j) return;
  if (e.target.hasAttribute("data-file"))
    send(j, j.files[e.target.dataset.file]);
  if (e.target.hasAttribute("data-run")) {
    if (runners.has(j)) runners.get(j).abort();
    else scan(j);
  }
};
$("#paste").onclick = async () => {
  try {
    input.value = await navigator.clipboard.readText();
  } catch {
    input.focus();
    $("#alert").textContent = "Paste your link into the field.";
  }
};
$("#clear").onclick = () => {
  if (
    jobs.length &&
    confirm("Clear saved links and stop scans on this device?")
  ) {
    for (const r of runners.values()) r.abort();
    jobs = [];
    save();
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
render();
