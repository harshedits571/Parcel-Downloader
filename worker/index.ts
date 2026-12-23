import home from "./home.html?raw";
const valid = /^[-_a-zA-Z0-9]{1,200}$/;
const headers = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};
const fail = (error: string, status = 422, extra: Record<string, string> = {}) =>
  Response.json({ error }, { headers: { ...headers, ...extra }, status });

// Generous per-isolate sliding-window rate limiter designed so genuine
// large transfers (50-200+ GB at 16 MB/range = ~12,800 requests) never trip it,
// while runaway bots or rapid spam loops are politely throttled.
// For multi-isolate global protection, also configure Cloudflare Rate Limiting
// rules in the dashboard when deploying.
const RATE_WINDOWS = {
  listing: { max: 60, windowMs: 60_000 }, // 60 folder scans/min per IP
  listingSame: { max: 15, windowMs: 60_000 }, // 15 scans of the exact same folder/min
  media: { max: 600, windowMs: 60_000 }, // 600 range/file requests/min (~576 GB/hr at 16 MB/range)
};
const rateBuckets = new Map<string, { count: number; resetAt: number }>();
let lastRateCleanup = 0;

function checkRate(
  key: string,
  max: number,
  windowMs: number,
): { ok: true } | { ok: false; retryAfter: number } {
  const now = Date.now();
  if (now - lastRateCleanup > 60_000 || rateBuckets.size > 10_000) {
    lastRateCleanup = now;
    for (const [k, v] of rateBuckets) {
      if (v.resetAt <= now) rateBuckets.delete(k);
    }
  }
  let bucket = rateBuckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, resetAt: now + windowMs };
    rateBuckets.set(key, bucket);
  }
  bucket.count++;
  if (bucket.count > max) {
    return {
      ok: false,
      retryAfter: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)),
    };
  }
  return { ok: true };
}

function getClientIp(req: Request): string {
  return (
    req.headers.get("cf-connecting-ip") ||
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    "local"
  );
}
const entities: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};
const decode = (s: string) =>
  s.replace(
    /&(amp|lt|gt|quot|apos|#\d+|#x[a-f0-9]+);/gi,
    (_, n: string) =>
      entities[n.toLowerCase()] ??
      String.fromCodePoint(Number(n.slice(1).replace(/^x/i, "0x"))),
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
      return {
        response: Response.json(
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
        ),
        approval: {
          kind: "size-only",
          id,
          confirm: fields.confirm,
          uuid: fields.uuid,
        },
      };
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
      const retryAfter = res.headers.get("retry-after");
      return fail(
        res.status === 429
          ? "Google rate limit. Waiting before retrying."
          : "Google Drive is temporarily unavailable (HTTP " +
              res.status +
              ").",
        res.status === 429 ? 429 : 503,
        retryAfter ? { "Retry-After": retryAfter } : {},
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
    if (/html/i.test(mime)) {
      const explained = await explainPage(res, id, type);
      if (explained instanceof Response) return explained;
      // Auto-follow Google's size-only confirmation once (never loops, never
      // bypasses malware/abuse/quota/permission warnings).
      if (!approval && explained.approval) {
        return media(id, key, type, offset, limit, explained.approval);
      }
      return explained.response;
    }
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
const legalPage = (title: string, body: string) => `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width,initial-scale=1" />
    <meta name="referrer" content="no-referrer" />
    <title>${title} · Parcel</title>
    <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
    <style>
      :root{font:15px/1.65 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:#14171a;background:#f6f7f8}
      *{box-sizing:border-box}
      body{margin:0}
      header,footer{background:#fff;border-color:#e2e5e9}
      header{border-bottom:1px solid #e2e5e9}
      footer{border-top:1px solid #e2e5e9;margin-top:48px;color:#6b7280;font-size:13px}
      .wrap{width:min(820px,92%);margin:auto;padding:20px 0}
      header .wrap,footer .wrap{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap}
      .brand{font-weight:600;font-size:18px;color:#14171a;text-decoration:none;letter-spacing:-0.02em}
      nav{display:flex;gap:18px;flex-wrap:wrap}
      nav a,footer a{color:#4b5563;text-decoration:none;font-size:14px}
      nav a:hover,footer a:hover{color:#14171a;text-decoration:underline}
      main{background:#fff;border:1px solid #e2e5e9;border-radius:12px;margin:32px auto;padding:36px 40px;width:min(820px,92%)}
      h1{font-size:28px;font-weight:600;letter-spacing:-0.02em;margin:0 0 8px}
      h2{font-size:17px;font-weight:600;margin:28px 0 8px;color:#14171a}
      p,li{color:#374151;margin:0 0 12px}
      ul{padding-left:20px;margin:0 0 12px}
      .muted{color:#6b7280;font-size:13px;margin-bottom:24px}
      .note{background:#f6f7f8;border:1px solid #e2e5e9;border-left:3px solid #0f5c5c;padding:12px 16px;border-radius:6px;margin:16px 0;font-size:14px}
      @media(max-width:600px){main{padding:24px 20px}}
    </style>
  </head>
  <body>
    <header>
      <div class="wrap">
        <a class="brand" href="/">Parcel</a>
        <nav>
          <a href="/">Downloader</a>
          <a href="/privacy">Privacy Policy</a>
          <a href="/terms">Terms of Service</a>
          <a href="/dmca">Disclaimer &amp; DMCA</a>
        </nav>
      </div>
    </header>
    <main>${body}</main>
    <footer>
      <div class="wrap">
        <span>&copy; 2026 Parcel &middot; Independent utility. Not affiliated with Google LLC.</span>
        <span><a href="/privacy">Privacy</a> &middot; <a href="/terms">Terms</a> &middot; <a href="/dmca">DMCA</a></span>
      </div>
    </footer>
  </body>
</html>`;

const PRIVACY_HTML = legalPage(
  "Privacy Policy",
  `<h1>Privacy Policy</h1>
  <p class="muted">Last updated: December 23, 2026</p>
  <p class="note"><strong>Summary:</strong> Parcel does not store your files, require an account, use advertising trackers, or sell personal data. Files stream directly from Google Drive to your device.</p>
  <h2>1. Information We Do Not Collect</h2>
  <ul>
    <li>We do not require account registration, names, passwords, or email addresses.</li>
    <li>We do not store, archive, index, inspect, or cache the contents of any downloaded files on our servers.</li>
    <li>We do not use third-party advertising networks or cross-site tracking cookies.</li>
  </ul>
  <h2>2. Information Processed Temporarily</h2>
  <ul>
    <li><strong>User-provided URLs:</strong> When you submit a Google Drive link, our server uses it solely to relay the requested public file or folder listing back to your browser in real time.</li>
    <li><strong>IP Address (Rate Limiting Only):</strong> Your IP address may be processed briefly in memory solely to prevent automated abuse and keep the service available for genuine users.</li>
  </ul>
  <h2>3. Local Browser Storage</h2>
  <p>Transfer history, folder permissions, theme preference, and download settings are stored strictly inside your own browser (via IndexedDB and localStorage). You can clear this data at any time using the <strong>Clear history</strong> button or your browser settings.</p>
  <h2>4. Third-Party Services</h2>
  <p>Downloads originate from Google Drive (<code>drive.google.com</code> / <code>docs.google.com</code>). Your use of Google Drive links is also governed by Google's own Privacy Policy and Terms of Service.</p>
  <h2>5. Contact</h2>
  <p>For privacy inquiries, contact: <strong>contact@yourdomain.com</strong> (replace with your active contact email before publishing).</p>`,
);

const TERMS_HTML = legalPage(
  "Terms of Service",
  `<h1>Terms of Service</h1>
  <p class="muted">Last updated: December 23, 2026</p>
  <p class="note"><strong>Notice:</strong> This template is provided for general informational purposes and is not formal legal advice. Consider reviewing it with a qualified attorney before large-scale commercial launch.</p>
  <h2>1. Acceptance of Terms</h2>
  <p>By accessing or using Parcel, you agree to be bound by these Terms of Service and all applicable laws and regulations. If you do not agree, do not use this website.</p>
  <h2>2. Description of Service</h2>
  <p>Parcel is an independent web utility that helps users download publicly shared files and folders directly from Google Drive links they provide. Parcel does not host, upload, store, or index user content.</p>
  <h2>3. User Responsibilities &amp; Acceptable Use</h2>
  <ul>
    <li>You may only submit links to content you own or have explicit legal permission to access and download.</li>
    <li>You agree not to use Parcel for copyright infringement, malware distribution, unauthorized access, scraping, or any unlawful purpose.</li>
    <li>You agree not to circumvent rate limits, spam the service, or interfere with its availability for other users.</li>
  </ul>
  <h2>4. Disclaimer of Warranties</h2>
  <p>Parcel is provided on an <strong>"AS IS"</strong> and <strong>"AS AVAILABLE"</strong> basis without warranties of any kind, whether express or implied, including fitness for a particular purpose, uninterrupted availability, or virus-free third-party files. Large files may not be virus-scanned by Google; you download third-party content entirely at your own risk.</p>
  <h2>5. Limitation of Liability</h2>
  <p>To the maximum extent permitted by law, the operators of Parcel shall not be liable for any direct, indirect, incidental, special, or consequential damages arising from your use of the service, interrupted transfers, data loss, or third-party files downloaded through user-supplied links.</p>
  <h2>6. No Affiliation</h2>
  <p>Parcel is an independent tool and is not affiliated with, endorsed by, or sponsored by Google LLC. Google Drive is a trademark of Google LLC.</p>
  <h2>7. Changes &amp; Termination</h2>
  <p>We reserve the right to modify, suspend, or discontinue the service, update these terms, or restrict abusive traffic at any time without prior notice.</p>`,
);

const DMCA_HTML = legalPage(
  "Disclaimer & DMCA",
  `<h1>Disclaimer &amp; DMCA Notice</h1>
  <p class="muted">Last updated: December 23, 2026</p>
  <h2>1. No Hosted Content</h2>
  <p>Parcel does <strong>not</strong> host, store, archive, index, search, or distribute any files, videos, documents, or copyrighted works. Every transfer is initiated strictly by an individual user who supplies a direct public Google Drive URL, and the data streams transiently from Google's servers to that user's browser.</p>
  <h2>2. Copyright Takedown Requests</h2>
  <p>Because Parcel does not possess or store any copy of third-party files, we cannot delete files from Google Drive. To have infringing material removed from the internet, please submit a formal copyright takedown notice directly to Google via Google's copyright reporting portal.</p>
  <h2>3. Notice to Operator</h2>
  <p>If you believe a specific URL or integration issue requires attention from the Parcel operator, please send a detailed notice containing the relevant link, proof of ownership or authorization, and your contact information to: <strong>dmca@yourdomain.com</strong> (replace with your active contact email before publishing).</p>
  <h2>4. Third-Party Files &amp; Safety</h2>
  <p>Parcel has no control over the content, accuracy, legality, or safety of files hosted on external services. Google does not virus-scan files over its size threshold; always verify the source before opening downloaded files.</p>`,
);

export default {
  async fetch(req: Request) {
    const url = new URL(req.url);
    if (url.pathname === "/robots.txt")
      return new Response("User-agent: *\nAllow: /\nDisallow: /listing\nDisallow: /media\nSitemap: " + url.origin + "/sitemap.xml\n", {
        headers: { ...headers, "Content-Type": "text/plain;charset=utf-8" },
      });
    if (url.pathname === "/sitemap.xml") {
      const urls = ["/", "/privacy", "/terms", "/dmca"]
        .map((p) => `<url><loc>${url.origin}${p}</loc></url>`)
        .join("");
      return new Response(
        `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`,
        { headers: { ...headers, "Content-Type": "application/xml;charset=utf-8" } },
      );
    }
    if (url.pathname === "/privacy")
      return new Response(PRIVACY_HTML, {
        headers: { ...headers, "Content-Type": "text/html;charset=utf-8" },
      });
    if (url.pathname === "/terms")
      return new Response(TERMS_HTML, {
        headers: { ...headers, "Content-Type": "text/html;charset=utf-8" },
      });
    if (url.pathname === "/dmca")
      return new Response(DMCA_HTML, {
        headers: { ...headers, "Content-Type": "text/html;charset=utf-8" },
      });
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
        ![512, 4194304, 16777216].includes(limit) ||
        typeof id !== "string" ||
        !valid.test(id) ||
        typeof key !== "string" ||
        (key && !valid.test(key)) ||
        (type && !formats.has(type))
      )
        return fail("Invalid Drive link", 400);
      const ip = getClientIp(req);
      if (url.pathname === "/listing") {
        const general = checkRate(
          `list:${ip}`,
          RATE_WINDOWS.listing.max,
          RATE_WINDOWS.listing.windowMs,
        );
        if (!general.ok)
          return fail(
            `Too many folder scans. Wait ${general.retryAfter}s and try again.`,
            429,
            { "Retry-After": String(general.retryAfter) },
          );
        const same = checkRate(
          `same:${ip}:${id}`,
          RATE_WINDOWS.listingSame.max,
          RATE_WINDOWS.listingSame.windowMs,
        );
        if (!same.ok)
          return fail(
            `This folder was scanned repeatedly. Wait ${same.retryAfter}s before scanning again.`,
            429,
            { "Retry-After": String(same.retryAfter) },
          );
      } else {
        const dl = checkRate(
          `media:${ip}`,
          RATE_WINDOWS.media.max,
          RATE_WINDOWS.media.windowMs,
        );
        if (!dl.ok)
          return fail(
            `Too many simultaneous requests. Waiting ${dl.retryAfter}s before continuing.`,
            429,
            { "Retry-After": String(dl.retryAfter) },
          );
      }
      return await (url.pathname === "/listing"
        ? listing(id, key)
        : media(id, key, type, offset, limit, approval));
    } catch {
      return fail("Drive connection interrupted. Retry later.", 503);
    }
  },
};
