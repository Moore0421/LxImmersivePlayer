const http = require("http");
const { URL } = require("url");

const DEFAULT_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

class MediaProxy {
  constructor(options = {}) {
    this.log = options.log || (() => {});
    this.server = null;
    this.port = 0;
  }

  async start() {
    if (this.server) return this.port;
    this.server = http.createServer((req, res) => {
      this.handle(req, res).catch((error) => {
        this.log("媒体代理失败: " + error.message);
        try {
          res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("proxy error");
        } catch (_) {}
      });
    });
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => resolve());
    });
    this.port = this.server.address().port;
    this.log("媒体代理已启动: http://127.0.0.1:" + this.port);
    return this.port;
  }

  getBaseUrl() {
    return this.port ? `http://127.0.0.1:${this.port}` : "";
  }

  wrap(url) {
    const value = String(url || "").trim();
    if (!value) return value;
    if (/^(data|blob|file):/i.test(value)) return value;
    if (!/^https?:\/\//i.test(value)) return value;
    if (!this.port) return value;
    return `${this.getBaseUrl()}/media?url=${encodeURIComponent(value)}`;
  }

  async handle(req, res) {
    const requestUrl = new URL(req.url || "/", `http://127.0.0.1:${this.port || 1}`);
    if (requestUrl.pathname !== "/media") {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("not found");
      return;
    }
    const target = requestUrl.searchParams.get("url");
    if (!target || !/^https?:\/\//i.test(target)) {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("invalid url");
      return;
    }

    const headers = {
      "User-Agent": DEFAULT_UA,
      "Accept": "*/*",
    };
    for (const name of ["range", "if-range", "accept-language"]) {
      if (req.headers[name]) headers[name] = req.headers[name];
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    let response;
    try {
      response = await fetch(target, {
        method: req.method === "HEAD" ? "HEAD" : "GET",
        headers,
        redirect: "follow",
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    const outHeaders = {
      "Content-Type": response.headers.get("content-type") || "application/octet-stream",
      "Accept-Ranges": response.headers.get("accept-ranges") || "bytes",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "no-store",
    };
    const contentLength = response.headers.get("content-length");
    const contentRange = response.headers.get("content-range");
    if (contentLength) outHeaders["Content-Length"] = contentLength;
    if (contentRange) outHeaders["Content-Range"] = contentRange;

    res.writeHead(response.status, outHeaders);
    if (req.method === "HEAD" || !response.body) {
      res.end();
      return;
    }
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!res.write(Buffer.from(value))) {
          await new Promise((resolve) => res.once("drain", resolve));
        }
      }
      res.end();
    } catch (error) {
      try { res.destroy(error); } catch (_) {}
    }
  }

  async stop() {
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    this.port = 0;
    await new Promise((resolve) => server.close(() => resolve()));
  }
}

module.exports = { MediaProxy };
