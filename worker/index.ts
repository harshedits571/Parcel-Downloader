import home from "./home.html?raw";
const valid = /^[-_a-zA-Z0-9]{1,200}$/;
const headers = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};
const fail = (error: string, status = 422) =>
  Response.json({ error }, { headers, status });
const decode = (s: string) =>
  s.replace(
    /&(amp|lt|gt|quot|apos|#\d+|#x[a-f0-9]+);/gi,
    (_, n) =>
      ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" })[n] ??
      String.fromCodePoint(Number(n.slice(1).replace(/^x/, "0x"))),
  );
async function listing(id: string, key: string) {
  const url = new URL("https://drive.google.com/embeddedfolderview");
  url.searchParams.set("id", id);
  if (key) url.searchParams.set("resourcekey", key);
  const res = await fetch(url, {
    redirect: "manual",
    signal: AbortSignal.timeout(25000),
  });
  if (!res.ok)
    return fail(
      "Google did not share this folder publicly or requires sign-in.",
    );
  const links: { href: string; name: string }[] = [];
  let title = "",
    entry = false,
    overflow = false,
    recognized = false;
  const output = new HTMLRewriter()
    .on("title", {
      text(t) {
        title += t.text;
      },
    })
    .on('[class*="flip-"],#folderview', {
      element() {
        recognized = true;
      },
    })
    .on("a[href]", {
      element(el) {
        entry = false;
        const href = decode(el.getAttribute("href") || "");
        if (
          !/^https:\/\/(drive|docs)\.google\.com\/(file\/d\/|drive\/folders\/|(?:document|spreadsheets|presentation|drawings)\/d\/|open\?)/i.test(
            href,
          )
        )
          return;
        if (links.length >= 5000) {
          overflow = true;
          return;
        }
        entry = true;
        links.push({ href, name: "" });
        el.onEndTag(() => {
          entry = false;
        });
      },
      text(t) {
        if (entry) links[links.length - 1].name += t.text;
      },
    })
    .transform(res);
  await output.body?.pipeTo(new WritableStream({ write() {} }));
  if (
    !title ||
    (!recognized && !links.length) ||
    /sign in|access denied|google accounts/i.test(title)
  )
    return fail("No public listing available. Check link sharing.");
  for (const item of links) item.name = decode(item.name);
  return Response.json(
    {
      title: decode(title),
      links,
      overflow:
        overflow ||
        links.length === 50 ||
        links.length === 100 ||
        links.length === 200 ||
        links.length === 500 ||
        links.length === 1000,
    },
    { headers },
  );
}
const formats = new Map([
  ["document", "docx"],
  ["spreadsheets", "xlsx"],
  ["presentation", "pptx"],
  ["drawings", "pdf"],
]);
async function media(id: string, key: string, type: string) {
  const ext = formats.get(type);
  let url = new URL(
    ext
      ? "https://docs.google.com/" +
          type +
          "/d/" +
          id +
          "/export" +
          (["presentation", "drawings"].includes(type)
            ? "/" + ext
            : "?format=" + ext)
      : "https://drive.usercontent.google.com/download?export=download&id=" +
          id,
  );
  if (key) url.searchParams.set("resourcekey", key);
  for (let i = 0; i < 4; i++) {
    const abort = new AbortController(),
      timer = setTimeout(() => abort.abort(), 30000);
    const res = await fetch(url, {
      redirect: "manual",
      signal: abort.signal,
      headers: { "Accept-Encoding": "identity" },
    }).finally(() => clearTimeout(timer));
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      await res.body?.cancel();
      url = new URL(res.headers.get("location") || "", url);
      if (
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        url.port ||
        !/^(drive\.usercontent\.google\.com|docs\.google\.com|drive\.google\.com|[a-z0-9-]+\.googleusercontent\.com)$/.test(
          url.hostname,
        )
      )
        break;
      continue;
    }
    const h = res.headers,
      cd = h.get("content-disposition") || "",
      mime = h.get("content-type") || "";
    if (
      res.status !== 200 ||
      !/^attachment\b/i.test(cd) ||
      /html|json|xml\b/i.test(
        mime.split(";")[0].replace("openxmlformats", ""),
      ) ||
      !res.body
    ) {
      await res.body?.cancel();
      return fail(
        res.status === 429
          ? "Google rate limit. Retry later."
          : "Google blocked the download or requires confirmation. No file saved.",
        res.status >= 500 || res.status === 429 ? 503 : 422,
      );
    }
    let name =
      cd.match(/filename="([^"]+)"/i)?.[1] ||
      cd.match(/filename=([^;]+)/i)?.[1] ||
      "";
    const encoded = cd.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
    if (encoded)
      try {
        name = decodeURIComponent(encoded);
      } catch {}
    const out = new Headers({
      ...headers,
      "Content-Type": "application/octet-stream",
      "Content-Disposition": "attachment",
      "X-Parcel-Name": encodeURIComponent(name),
      "X-Parcel-File": "1",
    });
    const len = h.get("content-length");
    if (len && !h.has("content-encoding")) out.set("X-Parcel-Length", len);
    return new Response(res.body, { headers: out });
  }
  return fail("Google requires an additional confirmation. No file saved.");
}
export default {
  async fetch(req: Request) {
    const url = new URL(req.url);
    if (url.pathname === "/")
      return new Response(home, {
        headers: {
          ...headers,
          "Content-Type": "text/html;charset=utf-8",
          "Content-Security-Policy":
            "default-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
        },
      });
    if (
      !["/listing", "/media"].includes(url.pathname) ||
      req.method !== "POST" ||
      req.headers.get("content-type") !== "application/json" ||
      req.headers.get("sec-fetch-site") !== "same-origin" ||
      Number(req.headers.get("content-length") || 0) > 2048
    )
      return fail("Invalid request", 400);
    try {
      const { id, key = "", type = "" } = (await req.json()) as any;
      if (
        typeof id !== "string" ||
        !valid.test(id) ||
        typeof key !== "string" ||
        (key && !valid.test(key)) ||
        (type && !formats.has(type))
      )
        return fail("Invalid Drive link", 400);
      return await (url.pathname === "/listing"
        ? listing(id, key)
        : media(id, key, type));
    } catch {
      return fail("Drive connection interrupted. Retry later.", 503);
    }
  },
};
