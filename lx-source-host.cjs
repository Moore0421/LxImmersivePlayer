const fs = require("fs");
const path = require("path");
const vm = require("vm");
const crypto = require("crypto");
const zlib = require("zlib");

const DEFAULT_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const QUALITY_ORDER = ["128k", "192k", "320k", "wav", "flac", "flac24bit", "dolby", "master"];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function toBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value && typeof value === "object" && typeof value.byteLength === "number") {
    return Buffer.from(value);
  }
  if (Array.isArray(value)) return Buffer.from(value);
  return Buffer.from(String(value ?? ""), "utf8");
}

function parseJsonLoose(text) {
  const clean = String(text || "").replace(/^\uFEFF/, "");
  try {
    return JSON.parse(clean);
  } catch (_) {
    try {
      return JSON.parse(clean.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, " "));
    } catch (_) {
      return undefined;
    }
  }
}

function looksLikeJson(text) {
  const trimmed = String(text || "").trim();
  return (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"));
}

function parseAesMode(mode) {
  const text = String(mode || "ECB_128_NoPadding").toUpperCase();
  if (text.includes("-")) return { name: String(mode).toLowerCase(), padding: !text.includes("NOPADDING") };
  const algorithm = text.includes("CBC") ? "cbc" : "ecb";
  const padding = !text.includes("NOPADDING");
  const bitsMatch = /(?:^|_)(128|192|256)(?:_|$)/.exec(text);
  const bits = bitsMatch ? bitsMatch[1] : "128";
  return { name: `aes-${bits}-${algorithm}`, padding };
}

function readScriptInfo(script) {
  const result = /^\/\*[\s\S]+?\*\//.exec(String(script || "").trim());
  if (!result) throw new Error("音源脚本缺少头部注释");
  const infos = {};
  for (const line of result[0].split(/\r?\n/)) {
    const match = /^\s?\*\s?@(\w+)\s+(.+)$/.exec(line);
    if (match) infos[match[1]] = match[2].trim();
  }
  return {
    name: infos.name || "未命名音源",
    description: infos.description || "",
    version: infos.version || "",
    author: infos.author || "",
    homepage: infos.homepage || "",
  };
}

class LxSourceHost {
  constructor(options) {
    this.userDataDir = options.userDataDir;
    this.log = options.log || (() => { });
    this.root = path.join(this.userDataDir, "lx-sources");
    this.stateFile = path.join(this.userDataDir, "lx-sources.json");
    this.sources = [];
    this.state = { sources: {} };
    this.initPromise = null;
    this.initialized = false;
  }

  ensureInit() {
    if (!this.initPromise) this.initPromise = this.init();
    return this.initPromise;
  }

  async init() {
    fs.mkdirSync(this.root, { recursive: true });
    this.state = this.readState();
    let files = [];
    try {
      files = fs.readdirSync(this.root).filter((name) => name.toLowerCase().endsWith(".js"));
    } catch (error) {
      this.log("LX 音源目录读取失败: " + error.message);
    }

    for (const file of files) {
      try {
        const source = this.parseFile(path.join(this.root, file));
        const saved = this.state.sources[source.id];
        source.enabled = saved ? saved.enabled !== false : true;
        this.sources.push(source);
      } catch (error) {
        this.log(`LX 音源解析失败 (${file}): ${error.message}`);
      }
    }

    for (const source of this.sources) {
      if (source.enabled) await this.loadSource(source);
    }

    this.initialized = true;
    this.log(`LX 音源宿主已初始化，已安装 ${this.sources.length} 个音源`);
    return this;
  }

  readState() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.stateFile, "utf8"));
      if (parsed && typeof parsed === "object" && parsed.sources && typeof parsed.sources === "object") {
        return { sources: parsed.sources };
      }
    } catch (_) { }
    return { sources: {} };
  }

  saveState() {
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      fs.writeFileSync(this.stateFile, JSON.stringify(this.state, null, 2));
    } catch (error) {
      this.log("LX 音源状态保存失败: " + error.message);
    }
  }

  parseFile(filePath) {
    const raw = fs.readFileSync(filePath, "utf8");
    const info = readScriptInfo(raw);
    const id = crypto.createHash("md5").update(raw.trim()).digest("hex");
    return {
      id,
      file: path.basename(filePath),
      path: filePath,
      raw,
      info,
      enabled: true,
      loaded: false,
      error: "",
      sources: null,
      handler: null,
      events: new Map(),
      context: null,
      timers: new Set(),
      initedPromise: null,
      resolveInited: null,
    };
  }

  createLxApi(source) {
    const self = this;
    const lx = {
      version: "2.12.7",
      env: "desktop",
      currentScriptInfo: {
        ...source.info,
        rawScript: source.raw,
      },
      EVENT_NAMES: {
        inited: "inited",
        request: "request",
        updateAlert: "updateAlert",
      },
      on(eventName, handler) {
        if (typeof eventName !== "string" || typeof handler !== "function") {
          return Promise.reject(new Error("The event is not supported: " + eventName));
        }
        source.events.set(eventName, handler);
        if (eventName === "request") source.handler = handler;
        return Promise.resolve();
      },
      send(eventName, data) {
        if (eventName === "inited") {
          if (data && data.sources && typeof data.sources === "object") {
            source.sources = data.sources;
            source.inited = true;
            if (source.resolveInited) source.resolveInited(true);
          }
          return Promise.resolve();
        }
        if (eventName === "updateAlert") {
          self.log(`[${source.info.name}] 音源更新提示: ${data && data.log ? data.log : ""}`);
          return Promise.resolve();
        }
        return Promise.reject(new Error("The event is not supported: " + eventName));
      },
      request(url, options, callback) {
        const controller = new AbortController();
        const timeout = Number(options?.timeout) > 0 ? Math.min(60000, Number(options.timeout)) : 60000;
        const timer = setTimeout(() => controller.abort(), timeout);
        const target = new URL(String(url));
        const headers = { "User-Agent": DEFAULT_UA, ...(options?.headers || {}) };
        let body = options?.body;
        if (options?.form && typeof options.form === "object") {
          body = new URLSearchParams(options.form).toString();
          headers["Content-Type"] = "application/x-www-form-urlencoded";
        } else if (options?.formData && typeof options.formData === "object") {
          const form = new FormData();
          for (const [key, value] of Object.entries(options.formData)) {
            if (value && value.buffer instanceof ArrayBuffer) form.append(key, new Blob([value]), value.name || "file");
            else form.append(key, String(value));
          }
          body = form;
        } else if (body && typeof body === "object" && !Buffer.isBuffer(body) && !(body instanceof Uint8Array)) {
          body = JSON.stringify(body);
          headers["Content-Type"] = "application/json";
        }

        fetch(target, {
          method: options?.method || "GET",
          headers,
          body,
          redirect: "follow",
          signal: controller.signal,
        }).then(async (response) => {
          clearTimeout(timer);
          const raw = Buffer.from(await response.arrayBuffer());
          const contentType = response.headers.get("content-type") || "";
          // 与 LX Music 一致：resp.body 始终是原始响应文本，脚本会自行 JSON.parse。
          // 之前自动解析成对象会让依赖 JSON.parse(resp.body) 的音源（酷狗/咪咕等）全部失败。
          const text = raw.toString("utf8");
          let json;
          if (contentType.includes("json") || looksLikeJson(text)) {
            json = parseJsonLoose(text);
          }
          if (typeof callback === "function") {
            callback(null, {
              statusCode: response.status,
              statusMessage: response.statusText,
              headers: Object.fromEntries(response.headers),
              bytes: raw.length,
              raw,
              body: text,
              json,
            }, text);
          }
        }).catch((error) => {
          clearTimeout(timer);
          if (typeof callback === "function") callback(error, null, null);
        });

        return () => controller.abort();
      },
      utils: {
        buffer: {
          from: (...args) => Buffer.from(...args),
          // 与 LX Music 保持一致：按 binary 解释输入，再按指定编码输出
          bufToString: (buffer, format) => Buffer.from(toBuffer(buffer), "binary").toString(format || "utf8"),
        },
        crypto: {
          md5: (value) => crypto.createHash("md5").update(toBuffer(value)).digest("hex"),
          randomBytes: (size) => crypto.randomBytes(Number(size) || 0),
          aesEncrypt: (buffer, mode, key, iv) => {
            // 与 LX Music 一致：直接返回 Buffer，由脚本自行决定是否转 base64
            const { name, padding } = parseAesMode(mode);
            const cipher = crypto.createCipheriv(name, toBuffer(key), iv ? toBuffer(iv) : null);
            cipher.setAutoPadding(padding);
            return Buffer.concat([cipher.update(toBuffer(buffer)), cipher.final()]);
          },
          rsaEncrypt: (buffer, key) => {
            // 与 LX Music 一致：左侧补零到 128 字节后使用 RSA_NO_PADDING
            const data = toBuffer(buffer);
            const padded = data.length < 128
              ? Buffer.concat([Buffer.alloc(128 - data.length), data])
              : data;
            return crypto.publicEncrypt(
              { key: Buffer.isBuffer(key) ? key : Buffer.from(String(key)), padding: crypto.constants.RSA_NO_PADDING },
              padded
            );
          },
        },
        zlib: {
          inflate: async (buffer) => zlib.inflateSync(toBuffer(buffer)),
          deflate: async (buffer) => zlib.deflateSync(toBuffer(buffer)),
        },
      },
    };
    return lx;
  }

  async loadSource(source) {
    if (!source || source.loaded) return source;
    source.initedPromise = new Promise((resolve) => { source.resolveInited = resolve; });
    const lx = this.createLxApi(source);
    const sandbox = {
      lx,
      console: {
        log: (...args) => this.log(`[${source.info.name}] ${args.map(String).join(" ")}`),
        info: (...args) => this.log(`[${source.info.name}] ${args.map(String).join(" ")}`),
        warn: (...args) => this.log(`[${source.info.name}] WARN ${args.map(String).join(" ")}`),
        error: (...args) => this.log(`[${source.info.name}] ERROR ${args.map(String).join(" ")}`),
      },
      Buffer,
      process: { platform: process.platform, arch: process.arch, env: {}, versions: {} },
      setTimeout: (fn, ms, ...args) => {
        const timer = setTimeout(fn, ms, ...args);
        source.timers.add(timer);
        return timer;
      },
      clearTimeout: (timer) => {
        source.timers.delete(timer);
        clearTimeout(timer);
      },
      setInterval: (fn, ms, ...args) => {
        const timer = setInterval(fn, ms, ...args);
        source.timers.add(timer);
        return timer;
      },
      clearInterval: (timer) => {
        source.timers.delete(timer);
        clearInterval(timer);
      },
      URL,
      URLSearchParams,
      TextEncoder,
      TextDecoder,
      AbortController,
      AbortSignal,
      Blob,
      FormData,
      fetch,
      atob: (value) => Buffer.from(String(value), "base64").toString("binary"),
      btoa: (value) => Buffer.from(String(value), "binary").toString("base64"),
      crypto: globalThis.crypto,
      performance,
      structuredClone,
      queueMicrotask,
    };

    try {
      const context = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
      source.context = context;
      vm.runInContext(source.raw, context, { filename: source.path, timeout: 15000 });
      await Promise.race([source.initedPromise, sleep(5000)]);
      if (!source.inited || !source.sources || typeof source.sources !== "object") {
        throw new Error("音源脚本未发送 inited 事件");
      }
      if (!source.handler) throw new Error("音源脚本未注册 request 事件");
      source.loaded = true;
      source.error = "";
      this.log(`[${source.info.name}] 已加载，支持源: ${Object.keys(source.sources).join(", ")}`);
    } catch (error) {
      source.loaded = false;
      source.error = error && error.message ? error.message : String(error);
      source.context = null;
      this.log(`[${source.info.name}] 加载失败: ${source.error}`);
    }
    return source;
  }

  unloadSource(source) {
    if (!source) return;
    for (const timer of source.timers) {
      clearTimeout(timer);
      clearInterval(timer);
    }
    source.timers.clear();
    source.context = null;
    source.handler = null;
    source.events.clear();
    source.loaded = false;
  }

  sourceInfo(source) {
    return {
      id: source.id,
      name: source.info.name,
      description: source.info.description,
      version: source.info.version,
      author: source.info.author,
      homepage: source.info.homepage,
      file: source.file,
      enabled: !!source.enabled,
      loaded: !!source.loaded,
      error: source.error || "",
      sources: source.sources
        ? Object.fromEntries(Object.entries(source.sources).map(([key, value]) => [
          key,
          {
            name: value?.name || key,
            qualitys: Array.isArray(value?.qualitys) ? value.qualitys : [],
            actions: Array.isArray(value?.actions) ? value.actions : [],
          },
        ]))
        : {},
    };
  }

  async listSources() {
    await this.ensureInit();
    return this.sources.map((source) => this.sourceInfo(source));
  }

  async setEnabled(id, enabled) {
    await this.ensureInit();
    const source = this.sources.find((item) => item.id === id);
    if (!source) throw new Error("音源不存在: " + id);
    source.enabled = !!enabled;
    this.state.sources[id] = { enabled: !!enabled };
    this.saveState();
    if (source.enabled) await this.loadSource(source);
    else this.unloadSource(source);
    return this.sourceInfo(source);
  }

  async importFromFile(filePath) {
    await this.ensureInit();
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) throw new Error("请选择 .js 音源脚本");
    if (stat.size > 5 * 1024 * 1024) throw new Error("音源脚本过大");
    const raw = fs.readFileSync(filePath, "utf8");
    const info = readScriptInfo(raw);
    const id = crypto.createHash("md5").update(raw.trim()).digest("hex");
    const target = path.join(this.root, `${id}.js`);
    fs.writeFileSync(target, raw, "utf8");

    const existing = this.sources.find((item) => item.id === id);
    if (existing) this.unloadSource(existing);
    const source = this.parseFile(target);
    source.enabled = true;
    this.state.sources[id] = { enabled: true, importedAt: Date.now() };
    this.saveState();

    if (existing) {
      const index = this.sources.indexOf(existing);
      if (index >= 0) this.sources.splice(index, 1, source);
    } else {
      this.sources.push(source);
    }
    await this.loadSource(source);
    this.log(`[${source.info.name}] 音源已导入`);
    return this.sourceInfo(source);
  }

  async removeSource(id) {
    await this.ensureInit();
    const source = this.sources.find((item) => item.id === id);
    if (!source) throw new Error("音源不存在: " + id);
    this.unloadSource(source);
    try {
      fs.rmSync(source.path, { force: true });
    } catch (_) { }
    this.sources = this.sources.filter((item) => item.id !== id);
    delete this.state.sources[id];
    this.saveState();
    return true;
  }

  toLxMusicInfo(musicInfo, source) {
    const meta = musicInfo.meta || {};
    const rawId = String(musicInfo.id || "");
    const bareId = rawId.includes("_") ? rawId.slice(rawId.indexOf("_") + 1) : rawId;
    const songmid = meta.musicId != null
      ? String(meta.musicId)
      : (meta.songId != null ? String(meta.songId) : bareId);

    const result = {
      id: musicInfo.id,
      name: musicInfo.name,
      singer: musicInfo.singer,
      source: meta.source || source,
      songmid,
      interval: musicInfo.interval,
      albumName: meta.albumName,
      albumId: meta.albumId,
      img: meta.picUrl || musicInfo.img || musicInfo.pic || "",
      lrc: musicInfo.lrc || meta.lrc || "",
      meta: { ...meta },
      typeUrl: musicInfo.typeUrl && typeof musicInfo.typeUrl === "object" ? musicInfo.typeUrl : {},
      types: {},
    };
    for (const [key, value] of Object.entries(meta.qualitys || {})) {
      result.types[key] = value && typeof value === "object"
        ? { ...value, size: value.sizeStr != null ? value.sizeStr : value.size }
        : value;
    }
    switch (result.source) {
      case "kg":
        result.hash = meta.hash;
        break;
      case "tx":
        result.strMediaMid = meta.strMediaMid;
        result.albumMid = meta.albumMid;
        result.songId = meta.songId;
        break;
      case "mg":
        result.copyrightId = meta.copyrightId;
        result.lrcUrl = meta.lrcUrl;
        result.mrcUrl = meta.mrcUrl;
        result.trcUrl = meta.trcUrl;
        break;
      default:
        break;
    }
    return result;
  }

  qualityOrder(requested) {
    const index = QUALITY_ORDER.indexOf(requested);
    if (index < 0) return QUALITY_ORDER.slice().reverse();
    return [
      ...QUALITY_ORDER.slice(0, index + 1).reverse(),
      ...QUALITY_ORDER.slice(index + 1),
    ];
  }

  // 播放地址预检：部分音源会返回失效后端地址（404 HTML、302 无跳转、JSON 错误页）。
  // 多音源并行时这类"伪直链"会抢占真正可用的音源，因此在返回前做一次轻量探测。
  async validatePlaybackUrl(url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      let current = url;
      // 最多跟随 4 次跳转，最终响应必须是音频/二进制而非网页或 JSON 错误页
      for (let hop = 0; hop < 4; hop += 1) {
        const response = await fetch(current, {
          method: "GET",
          headers: { "User-Agent": DEFAULT_UA, Range: "bytes=0-1" },
          redirect: "manual",
          signal: controller.signal,
        });
        const status = response.status;
        const location = response.headers.get("location") || "";
        const type = String(response.headers.get("content-type") || "").toLowerCase();
        try { await response.body?.cancel(); } catch (_) { }
        if (status >= 300 && status < 400) {
          if (!/^https?:\/\//i.test(location) && !location.startsWith("/")) return false;
          current = new URL(location, current).toString();
          continue;
        }
        if (status >= 400) return false;
        if (/text\/html|application\/json|text\/plain/.test(type)) return false;
        return true;
      }
      return false;
    } catch (_) {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async resolveCandidate(candidate, source, quality, musicInfo) {
    try {
      const url = await Promise.race([
        Promise.resolve().then(() => candidate.handler({
          source,
          action: "musicUrl",
          info: { type: quality, musicInfo },
        })),
        new Promise((_, reject) => {
          const timer = setTimeout(() => reject(new Error("音源响应超时")), 60000);
          timer.unref?.();
        }),
      ]);
      if (typeof url === "string" && url.trim()) {
        const normalized = url.trim().startsWith("//") ? "https:" + url.trim() : url.trim();
        const playable = await this.validatePlaybackUrl(normalized);
        if (!playable) throw new Error("返回的播放地址不可用");
        return {
          url: normalized,
          quality,
          scriptId: candidate.id,
          sourceName: candidate.info.name,
        };
      }
      if (url != null) throw new Error("音源返回了无效的播放地址");
      throw new Error("音源返回了空地址");
    } catch (error) {
      const detail = error && (error.stack || error.message) ? (error.stack || error.message) : String(error);
      this.log(`[${candidate.info.name}] ${source}/${quality} 失败: ${detail}`);
      throw error;
    }
  }

  async resolveUrl(params = {}) {
    await this.ensureInit();
    const source = String(params.source || params.musicInfo?.meta?.source || "");
    if (!source) throw new Error("缺少音源类型");
    if (!params.musicInfo) throw new Error("缺少歌曲信息");

    const requested = String(params.quality || "128k");
    const order = this.qualityOrder(requested);
    const musicInfo = this.toLxMusicInfo(params.musicInfo, source);
    const excluded = new Set(
      (Array.isArray(params.excludeScriptIds) ? params.excludeScriptIds : [])
        .map((id) => String(id || ""))
        .filter(Boolean)
    );
    let lastError = null;
    let lastSourceName = "";

    for (const quality of order) {
      const candidates = this.sources.filter((item) => {
        if (excluded.has(item.id)) return false;
        if (!item.enabled || !item.loaded || !item.sources || !item.handler) return false;
        const sourceInfo = item.sources[source];
        if (!sourceInfo) return false;
        const qualitys = Array.isArray(sourceInfo.qualitys) ? sourceInfo.qualitys : [];
        return qualitys.includes(quality);
      });
      if (!candidates.length) continue;
      // 多音源并行尝试：失效音源（如某些平台的后端全部下线）不再阻塞可用音源
      try {
        return await Promise.any(candidates.map((candidate) =>
          this.resolveCandidate(candidate, source, quality, musicInfo).catch((error) => {
            lastError = error;
            lastSourceName = candidate.info.name;
            throw error;
          })
        ));
      } catch (_) {
        // 当前音质全部失败，继续尝试下一档音质
      }
    }

    if (lastError) {
      const message = lastError.message && String(lastError.message).trim()
        ? String(lastError.message)
        : "服务端返回异常";
      const error = new Error(`${lastSourceName || "音源"}：${message}`);
      error.cause = lastError;
      throw error;
    }
    throw new Error(`没有可用的 LX 音源支持 ${source}，请导入并启用音源脚本`);
  }

  dispose() {
    for (const source of this.sources) this.unloadSource(source);
  }
}

module.exports = {
  LxSourceHost,
  readScriptInfo,
};
