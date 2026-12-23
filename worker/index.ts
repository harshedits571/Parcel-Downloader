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
async function explainPage(res: Response, id: string, type: string) {
  const reader = res.body?.getReader();
  let sample = "";
  try {
    while (reader && sample.length < 16384) {
      const { value, done } = await reader.read();
      if (done) break;
      sample += new TextDecoder().decode(value.subarray(0, 16384));
    }
  } finally {
    await reader?.cancel().catch(() => {});
  }
  const text = sample.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
  if (
    /malware|infected|abus(?:e|ive)|dangerous|harmful|violat(?:e|ion)|blocked|phishing|suspicious|known virus|contains a virus|virus detected|unsafe|malicious/i.test(
      text,
    )
  )
    return fail(
      "Google reported a security or policy restriction. Parcel cannot approve this file.",
    );
  if (/quota|too many users|download limit|exceeded/i.test(text))
    return fail("Google's download quota was reached. Try later.");
  if (
    /sign in|request access|access denied|permission|not authorized|forbidden|access required|disabled downloads/i.test(
      text,
    )
  )
    return fail(
      "Google requires sign-in or permission. Check access in Drive.",
    );
  // Only offer Google's own GET form for the size warning. Never infer
  // confirmation values, send cookies or follow arbitrary form actions.
  const fields: Record<string, string> = Object.create(null);
  const form = sample.match(
    /<form id="download-form" action="https:\/\/drive\.usercontent\.google\.com\/download" method="get">([\s\S]*?)<\/form>/i,
  );
  if (
    form &&
    !type &&
    res.status === 200 &&
    /virus scan warning/i.test(text) &&
    /too large for google to scan for viruses/i.test(text) &&
    !/malware|infected|abusive|quota|dangerous/i.test(text)
  ) {
    const inputs = [
      ...form[1].matchAll(
        /<input type="hidden" name="([a-z]+)" value="([^"]*)"/gi,
      ),
    ];
    for (const m of inputs) fields[m[1]] = decode(m[2]);
    const label = decode(
      text
        .split(/scan this file for viruses\./i)
        .pop()
        ?.split(/is too large/i)[0]
        ?.trim() || "",
    ).slice(-350);
    if (
      /<title>Google Drive - Virus scan warning<\/title>/i.test(sample) &&
      (form[1].match(/<input\b/gi) || []).length === inputs.length + 1 &&
      /<input type="submit" id="uc-download-link"/i.test(form[1]) &&
      Object.keys(fields).length === inputs.length &&
      fields.id === id &&
      fields.export === "download" &&
      valid.test(fields.confirm || "") &&
      valid.test(fields.uuid || "") &&
      Object.keys(fields).every((k) =>
        ["id", "export", "confirm", "uuid", "resourcekey"].includes(k),
      )
    ) {
      return Response.json(
        {
          error:
            "Google cannot scan this file for viruses. Review it before downloading.",
          review: {
            kind: "size-only",
            id,
            label,
            confirm: fields.confirm,
            uuid: fields.uuid,
          },
        },
        { status: 409, headers },
      );
    }
  }
  if (
    /virus scan warning|too large for google to scan|can.t scan this file for viruses/i.test(
      text,
    )
  )
    return fail(
      "Google cannot scan this file for viruses. Open in new tab to review Google's warning. Only download if you trust the source, then use Import original.",
    );
  if (/quota exceeded|too many users|download limit/i.test(text))
    return fail("Google's download quota was reached. Try later.");
  if (/sign in|request access|access denied|permission/i.test(text))
    return fail(
      "Google requires sign-in or permission. Check access in Drive.",
    );
  return fail(
    "Google returned a web page instead of a file. Open in new tab to check access or warnings.",
  );
}
async function media(
  id: string,
  key: string,
  type: string,
  offset: number | null,
  limit: number,
  approval?: { kind: string; id: string; confirm: string; uuid: string },
) {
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
  if (approval) {
    if (
      type ||
      approval.kind !== "size-only" ||
      approval.id !== id ||
      !valid.test(approval.confirm || "") ||
      !valid.test(approval.uuid || "")
    )
      return fail("Invalid Google confirmation.", 400);
    url.searchParams.set("confirm", approval.confirm);
    url.searchParams.set("uuid", approval.uuid);
  }
  for (let i = 0; i < 4; i++) {
    const abort = new AbortController(),
      timer = setTimeout(() => abort.abort(), 30000);
    const res = await fetch(url, {
      redirect: "manual",
      signal: abort.signal,
      headers: {
        "Accept-Encoding": "identity",
        ...(offset === null
          ? {}
          : { Range: "bytes=" + offset + "-" + (offset + limit - 1) }),
      },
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
    if (res.status === 429 || res.status >= 500) {
      await res.body?.cancel();
      return fail(
        res.status === 429
          ? "Google rate limit. Try later."
          : "Google Drive is temporarily unavailable (HTTP " +
              res.status +
              ").",
        503,
      );
    }
    if (
      res.status === 416 &&
      offset === 0 &&
      h.get("content-range") === "bytes */0"
    )
      return media(id, key, type, null, limit, approval);
    if (res.status === 404 || res.status === 410) {
      await res.body?.cancel();
      return fail(
        "Google could not find a publicly available file at this link.",
      );
    }
    if (/html/i.test(mime)) return explainPage(res, id, type);
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel();
      return fail(
        "Google denied public download access. Check permissions in Drive.",
      );
    }
    if (![200, 206].includes(res.status) || !res.body) {
      await res.body?.cancel();
      return fail(
        "No downloadable body from Google (HTTP " + res.status + ").",
      );
    }
    if (
      !/^attachment\b/i.test(cd) &&
      !/^video\/[a-z0-9.+-]+(?:;|$)/i.test(mime) &&
      !/^application\/octet-stream\b/i.test(mime)
    ) {
      await res.body.cancel();
      return fail(
        "Google did not return a downloadable file. Review the link in Drive.",
      );
    }
    const match = h.get("content-range")?.match(/^bytes (\d+)-(\d+)\/(\d+)$/i);
    if (res.status === 206) {
      if (
        offset === null ||
        !match ||
        +match[1] !== offset ||
        !Number.isSafeInteger(+match[3]) ||
        +match[3] <= offset ||
        +match[2] !== Math.min(offset + limit, +match[3]) - 1 ||
        h.has("content-encoding")
      ) {
        await res.body.cancel();
        return fail(
          "Drive returned an inconsistent byte range. Retry the file.",
          502,
        );
      }
    } else if (offset !== null && (offset !== 0 || limit === 512)) {
      await res.body.cancel();
      return fail("Drive did not honor the requested byte range.");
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
    if (res.status === 206 && match) {
      out.set("X-Parcel-Range", match.slice(1).join("/"));
      out.set("X-Parcel-Length", match[3]);
      out.set(
        "X-Parcel-Version",
        h.get("etag") || h.get("last-modified") || "",
      );
      out.set("Content-Range", h.get("content-range")!);
    }
    return new Response(res.body, { headers: out, status: res.status });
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
      const {
        id,
        key = "",
        type = "",
        approval,
        offset = null,
        limit = 4194304,
      } = (await req.json()) as any;
      if (
        (offset !== null &&
          (!Number.isSafeInteger(offset) ||
            offset < 0 ||
            offset > 6e12 ||
            type)) ||
        ![512, 4194304].includes(limit) ||
        typeof id !== "string" ||
        !valid.test(id) ||
        typeof key !== "string" ||
        (key && !valid.test(key)) ||
        (type && !formats.has(type))
      )
        return fail("Invalid Drive link", 400);
      return await (url.pathname === "/listing"
        ? listing(id, key)
        : media(id, key, type, offset, limit, approval));
    } catch {
      return fail("Drive connection interrupted. Retry later.", 503);
    }
  },
};
