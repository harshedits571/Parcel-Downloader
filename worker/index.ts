import home from "./home.html?raw";
const valid = /^[-_a-zA-Z0-9]{1,200}$/;
export default {
  async fetch(req: Request) {
    const path = new URL(req.url).pathname;
    if (path === "/")
      return new Response(home, {
        headers: {
          "Content-Type": "text/html;charset=utf-8",
          "Referrer-Policy": "no-referrer",
        },
      });
    if (
      path !== "/listing" ||
      req.method !== "POST" ||
      req.headers.get("Content-Type") !== "application/json"
    )
      return new Response("Not found", { status: 404 });
    try {
      const { id, key } = (await req.json()) as { id: string; key: string };
      if (
        typeof id !== "string" ||
        !valid.test(id) ||
        typeof key !== "string" ||
        (key && !valid.test(key))
      )
        throw Error();
      const url = new URL("https://drive.google.com/embeddedfolderview");
      url.searchParams.set("id", id);
      if (key) url.searchParams.set("resourcekey", key);
      const response = await fetch(url, {
        redirect: "manual",
        signal: AbortSignal.timeout(12000),
      });
      if (!response.ok) throw Error();
      const links: { href: string; name: string }[] = [];
      let item: { href: string; name: string } | undefined;
      const view = new HTMLRewriter()
        .on("a[href]", {
          element(el) {
            item = undefined;
            if (links.length >= 1000) return;
            const href = el.getAttribute("href") || "";
            if (!/^https:\/\/(drive|docs)\.google\.com\//i.test(href)) return;
            item = { href: href.replaceAll("&amp;", "&"), name: "" };
            links.push(item);
            el.onEndTag(() => {
              item = undefined;
            });
          },
          text(t) {
            if (item && item.name.length < 300) item.name += t.text;
          },
        })
        .transform(response);
      await view.body?.pipeTo(new WritableStream({ write() {} }));
      return Response.json(
        { links },
        { headers: { "Cache-Control": "no-store" } },
      );
    } catch {
      return Response.json({ links: [] }, { status: 400 });
    }
  },
};
