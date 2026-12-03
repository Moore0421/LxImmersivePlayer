const fs = require("fs");
const path = require("path");
const vm = require("vm");
const crypto = require("crypto");
const zlib = require("zlib");

const ENGINE_VERSION = "1.4.0";
const STORE_LIST_URL = "https://raw.githubusercontent.com/any-listen/any-listen-extension-store/main/datas/list.json";
const STORE_LIST_API = "https://api.github.com/repos/any-listen/any-listen-extension-store/contents/datas/list.json?ref=main";
const DEFAULT_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const MAX_EXTENSION_BYTES = 30 * 1024 * 1024;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readTarString(buffer, offset, length) {
  let end = offset;
  const max = offset + length;
  while (end < max && buffer[end] !== 0) end += 1;
  return buffer.toString("utf8", offset, end);
}

function parseTar(buffer) {
  const entries = [];
  let offset = 0;
  let longName = "";
  let paxPath = "";

  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;

    let name = readTarString(header, 0, 100);
    const sizeText = readTarString(header, 124, 12).trim();
    const size = parseInt(sizeText || "0", 8);
    const type = String.fromCharCode(header[156] || 48);
    const prefix = readTarString(header, 345, 155);

    if (Number.isNaN(size) || size < 0) break;

    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    const data = buffer.subarray(dataStart, Math.min(dataEnd, buffer.length));
    const next = dataStart + Math.ceil(size / 512) * 512;

    if (type === "L") {
      longName = data.toString("utf8").replace(/\0.*$/, "");
      offset = next;
      continue;
    }

    if (type === "x") {
      const pax = data.toString("utf8");
      const match = /(?:^|\n)\d+ path=([^\n]+)/.exec(pax);
      if (match) paxPath = match[1];
      offset = next;
      continue;
    }

    if (type === "g") {
      offset = next;
      continue;
    }

    if (longName) {
      name = longName;
      longName = "";
    } else if (paxPath) {
      name = paxPath;
      paxPath = "";
    }

    const fullName = prefix ? `${prefix}/${name}` : name;
    if (fullName) {
      entries.push({
        name: fullName,
        type,
        size,
        data,
      });
    }

    offset = next;
  }

  return entries;
}

function safeRelativePath(name) {
  const normalized = String(name || "")
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "");
  const parts = normalized.split("/").filter((part) => part && part !== ".");
  if (parts.some((part) => part === "..")) {
    throw new Error("扩展包包含不安全的路径: " + name);
  }
  return parts.join("/");
}

function extractTarEntries(entries, destination) {
  for (const entry of entries) {
    const relative = safeRelativePath(entry.name);
    if (!relative) continue;
    const target = path.join(destination, relative);
    if (entry.type === "5" || entry.name.endsWith("/")) {
      fs.mkdirSync(target, { recursive: true });
      continue;
    }
    if (entry.type !== "0" && entry.type !== "\0") continue;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, entry.data, { mode: 0o644 });
  }
}

function compareVersions(a, b) {
  const left = String(a || "0").replace(/^v/i, "").split(".").map((part) => parseInt(part, 10) || 0);
  const right = String(b || "0").replace(/^v/i, "").split(".").map((part) => parseInt(part, 10) || 0);
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    const diff = (left[i] || 0) - (right[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

function isJsonText(text) {
  const trimmed = String(text || "").replace(/^\uFEFF/, "").trim();
  return (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"));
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

function toBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  // VM 内创建的 Uint8Array 与宿主不在同一个 realm，instanceof 会失效
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value && typeof value === "object" && typeof value.byteLength === "number") {
    return Buffer.from(value);
  }
  if (Array.isArray(value)) return Buffer.from(value);
  return Buffer.from(String(value ?? ""), "utf8");
}

function parseAesMode(mode) {
  const text = String(mode || "ECB_128_NoPadding").toUpperCase();
  const algorithm = text.includes("CBC") ? "cbc" : "ecb";
  const padding = !text.includes("NOPADDING");
  const bitsMatch = /(?:^|_)(128|192|256)(?:_|$)/.exec(text);
  const bits = bitsMatch ? bitsMatch[1] : "128";
  return { algorithm, padding, bits };
}

class ExtensionHost {
  constructor(options) {
    this.userDataDir = options.userDataDir;
    this.storeFetch = options.storeFetch || fetch;
    this.log = options.log || (() => {});
    this.locale = options.locale || "zh-cn";
    this.root = path.join(this.userDataDir, "extensions");
    this.stateFile = path.join(this.userDataDir, "extensions.json");
    this.extensions = [];
    this.state = { extensions: {} };
    this.storeCache = null;
    this.storeCacheAt = 0;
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
    let dirs = [];
    try {
      dirs = fs.readdirSync(this.root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
        .map((entry) => path.join(this.root, entry.name));
    } catch (error) {
      this.log("扩展目录读取失败: " + error.message);
    }

    for (const dir of dirs) {
      try {
        const extension = this.parseExtensionDir(dir);
        const saved = this.state.extensions[extension.id];
        extension.enabled = saved ? saved.enabled !== false : true;
        this.extensions.push(extension);
      } catch (error) {
        this.log(`扩展加载失败 (${path.basename(dir)}): ${error.message}`);
      }
    }

    for (const extension of this.extensions) {
      if (!extension.enabled) continue;
      await this.loadExtension(extension);
    }

    this.initialized = true;
    this.log(`扩展宿主已初始化，已安装 ${this.extensions.length} 个扩展`);
    return this;
  }

  readState() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.stateFile, "utf8"));
      if (parsed && typeof parsed === "object" && parsed.extensions && typeof parsed.extensions === "object") {
        return { extensions: parsed.extensions };
      }
    } catch (_) {}
    return { extensions: {} };
  }

  saveState() {
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      fs.writeFileSync(this.stateFile, JSON.stringify(this.state, null, 2));
    } catch (error) {
      this.log("扩展状态保存失败: " + error.message);
    }
  }

  parseExtensionDir(dir) {
    const manifestPath = path.join(dir, "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const id = String(manifest.id || "").trim();
    if (!id || !/^[A-Za-z0-9._-]+$/.test(id)) {
      throw new Error("扩展 manifest 缺少合法的 id");
    }
    if (!manifest.main) manifest.main = "main.js";
    const entry = path.join(dir, manifest.main);
    if (!fs.existsSync(entry)) throw new Error("扩展入口不存在: " + manifest.main);

    return {
      id,
      name: String(manifest.name || id),
      version: String(manifest.version || "0.0.0"),
      description: String(manifest.description || ""),
      author: String(manifest.author || ""),
      homepage: String(manifest.homepage || ""),
      license: String(manifest.license || ""),
      dir,
      manifest,
      enabled: true,
      loaded: false,
      error: "",
      actions: null,
      listActions: null,
      api: null,
      context: null,
      timers: new Set(),
      commands: new Map(),
      configListeners: new Set(),
      i18n: {},
      config: {},
    };
  }

  getExtensionDataDir(extension) {
    return path.join(extension.dir, "data");
  }

  getExtensionConfigFile(extension) {
    return path.join(this.getExtensionDataDir(extension), "config.json");
  }

  loadI18n(extension) {
    const i18nDir = path.join(extension.dir, "i18n");
    const candidates = [];
    for (const locale of ["en-us", "zh-cn", this.locale]) {
      if (!candidates.includes(locale)) candidates.push(locale);
    }
    const messages = {};
    for (const locale of candidates) {
      try {
        const file = path.join(i18nDir, `${locale}.json`);
        if (fs.existsSync(file)) {
          Object.assign(messages, JSON.parse(fs.readFileSync(file, "utf8")));
        }
      } catch (_) {}
    }
    extension.i18n = messages;
    return messages;
  }

  createTranslator(extension) {
    const messages = this.loadI18n(extension);
    return (key, data) => {
      const rawKey = String(key ?? "");
      const lookupKey = rawKey.replace(/^\{/, "").replace(/\}$/, "");
      let text = messages[lookupKey] ?? messages[rawKey] ?? rawKey;
      if (data && typeof data === "object") {
        text = String(text).replace(/\{(\w+)\}/g, (match, name) => {
          return Object.prototype.hasOwnProperty.call(data, name) ? String(data[name]) : match;
        });
      }
      return text;
    };
  }

  createExtensionApi(extension, translate) {
    const dataDir = this.getExtensionDataDir(extension);
    fs.mkdirSync(dataDir, { recursive: true });

    const configFile = this.getExtensionConfigFile(extension);
    const defaults = {};
    const settings = extension.manifest.contributes && extension.manifest.contributes.settings;
    if (Array.isArray(settings)) {
      for (const item of settings) {
        if (item && item.field) defaults[item.field] = item.default;
      }
    }
    try {
      extension.config = { ...defaults, ...JSON.parse(fs.readFileSync(configFile, "utf8")) };
    } catch (_) {
      extension.config = { ...defaults };
    }

    const saveConfig = () => {
      try {
        fs.mkdirSync(path.dirname(configFile), { recursive: true });
        fs.writeFileSync(configFile, JSON.stringify(extension.config, null, 2));
      } catch (error) {
        this.log(`[${extension.id}] 配置保存失败: ${error.message}`);
      }
    };

    const notifyConfig = (keys) => {
      for (const listener of extension.configListeners) {
        try {
          listener(keys, extension.config);
        } catch (error) {
          this.log(`[${extension.id}] 配置回调失败: ${error.message}`);
        }
      }
    };

    const safeStoragePath = (relative) => {
      const target = path.resolve(dataDir, safeRelativePath(relative));
      if (!target.startsWith(path.resolve(dataDir) + path.sep) && target !== path.resolve(dataDir)) {
        throw new Error("非法的扩展存储路径");
      }
      return target;
    };

    const trackedTimeout = (fn, ms, ...args) => {
      const timer = setTimeout(() => {
        extension.timers.delete(timer);
        fn(...args);
      }, ms);
      extension.timers.add(timer);
      return timer;
    };

    const trackedInterval = (fn, ms, ...args) => {
      const timer = setInterval(fn, ms, ...args);
      extension.timers.add(timer);
      return timer;
    };

    const request = async (url, options = {}) => {
      const target = new URL(String(url));
      if (options.query && typeof options.query === "object") {
        for (const [key, value] of Object.entries(options.query)) {
          if (value !== undefined && value !== null) target.searchParams.set(key, String(value));
        }
      }

      const headers = { "User-Agent": DEFAULT_UA, ...(options.headers || {}) };
      let body = options.body;
      if (options.json !== undefined) {
        body = JSON.stringify(options.json);
        headers["Content-Type"] = "application/json";
      } else if (options.form && typeof options.form === "object") {
        body = new URLSearchParams(options.form).toString();
        headers["Content-Type"] = "application/x-www-form-urlencoded";
      } else if (options.formdata && typeof options.formdata === "object") {
        const form = new FormData();
        for (const [key, value] of Object.entries(options.formdata)) {
          if (value && value.buffer instanceof ArrayBuffer) {
            form.append(key, new Blob([value]), value.name || "file");
          } else {
            form.append(key, String(value));
          }
        }
        body = form;
      } else if (body && typeof body === "object" && !Buffer.isBuffer(body) && !(body instanceof Uint8Array)) {
        body = JSON.stringify(body);
        headers["Content-Type"] = "application/json";
      }

      const timeout = Number(options.timeout) > 0 ? Number(options.timeout) : 20000;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeout);
      let response;
      try {
        response = await fetch(target, {
          method: options.method || "GET",
          headers,
          body,
          redirect: "follow",
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }

      const raw = Buffer.from(await response.arrayBuffer());
      const contentType = response.headers.get("content-type") || "";
      const history = [target.toString()];
      if (response.url && response.url !== target.toString()) history.push(response.url);

      if (options.needRaw) {
        // 部分扩展（如酷我歌词）会直接访问 response.raw 做 slice / zlib.inflate
        return { statusCode: response.status, statusMessage: response.statusText, headers: Object.fromEntries(response.headers), body: raw, raw, history };
      }
      if (options.binary) {
        return { statusCode: response.status, statusMessage: response.statusText, headers: Object.fromEntries(response.headers), body: new Uint8Array(raw), raw, history };
      }

      const text = raw.toString("utf8");
      let parsedBody = text;
      if (options.text || options.xml) {
        parsedBody = text;
      } else if (options.json) {
        parsedBody = parseJsonLoose(text);
        if (parsedBody === undefined) parsedBody = text;
      } else if (contentType.includes("json") || isJsonText(text)) {
        const parsed = parseJsonLoose(text);
        parsedBody = parsed === undefined ? text : parsed;
      }

      return {
        statusCode: response.status,
        statusMessage: response.statusText,
        headers: Object.fromEntries(response.headers),
        body: parsedBody,
        history,
      };
    };

    const cryptoApi = {
      md5: async (value) => crypto.createHash("md5").update(toBuffer(value)).digest("hex"),
      sha1: async (value) => crypto.createHash("sha1").update(toBuffer(value)).digest("hex"),
      sha256: async (value) => crypto.createHash("sha256").update(toBuffer(value)).digest("hex"),
      sha512: async (value) => crypto.createHash("sha512").update(toBuffer(value)).digest("hex"),
      randomBytes: async (size) => new Uint8Array(crypto.randomBytes(Number(size) || 0)),
      aesEncrypt: async (mode, data, key, iv) => {
        const { algorithm, bits } = parseAesMode(mode);
        const cipher = crypto.createCipheriv(
          `aes-${bits}-${algorithm}`,
          toBuffer(key).subarray(0, Number(bits) / 8),
          algorithm === "cbc" ? toBuffer(iv).subarray(0, 16) : null
        );
        const output = Buffer.concat([cipher.update(toBuffer(data)), cipher.final()]).toString("base64");
        return output;
      },
      aesDecrypt: async (mode, data, key, iv, encoding = "binary") => {
        const { algorithm, bits } = parseAesMode(mode);
        const decipher = crypto.createDecipheriv(
          `aes-${bits}-${algorithm}`,
          toBuffer(key).subarray(0, Number(bits) / 8),
          algorithm === "cbc" ? toBuffer(iv).subarray(0, 16) : null
        );
        const output = Buffer.concat([decipher.update(toBuffer(data)), decipher.final()]);
        return encoding === "utf-8" ? output.toString("utf8") : new Uint8Array(output);
      },
      rsaEncrypt: async (mode, data, key) => {
        const modeText = String(mode || "");
        const padding = modeText.includes("OAEP")
          ? crypto.constants.RSA_PKCS1_OAEP_PADDING
          : modeText.includes("NO_PADDING")
            ? crypto.constants.RSA_NO_PADDING
            : crypto.constants.RSA_PKCS1_PADDING;
        let dataBuffer = toBuffer(data);
        if (padding === crypto.constants.RSA_NO_PADDING && dataBuffer.length < 128) {
          dataBuffer = Buffer.concat([Buffer.alloc(128 - dataBuffer.length), dataBuffer]);
        }
        return crypto.publicEncrypt(
          { key: toBuffer(key), padding },
          dataBuffer
        ).toString("base64");
      },
      rsaDecrypt: async (mode, data, key, encoding = "binary") => {
        const modeText = String(mode || "");
        const padding = modeText.includes("OAEP")
          ? crypto.constants.RSA_PKCS1_OAEP_PADDING
          : modeText.includes("NO_PADDING")
            ? crypto.constants.RSA_NO_PADDING
            : crypto.constants.RSA_PKCS1_PADDING;
        let dataBuffer = toBuffer(data);
        if (padding === crypto.constants.RSA_NO_PADDING && dataBuffer.length < 128) {
          dataBuffer = Buffer.concat([Buffer.alloc(128 - dataBuffer.length), dataBuffer]);
        }
        const output = crypto.privateDecrypt(
          { key: toBuffer(key), padding },
          dataBuffer
        );
        return encoding === "utf-8" ? output.toString("utf8") : new Uint8Array(output);
      },
    };

    const dataConverter = (input, from = "utf-8", to) => {
      let buffer;
      if (typeof input === "string") {
        if (from === "base64") buffer = Buffer.from(input, "base64");
        else if (from === "hex") buffer = Buffer.from(input, "hex");
        else buffer = Buffer.from(input, "utf8");
      } else {
        buffer = toBuffer(input);
      }
      const target = to || (typeof input === "string" ? "binary" : "utf-8");
      if (target === "binary") return new Uint8Array(buffer);
      if (target === "base64") return buffer.toString("base64");
      if (target === "hex") return buffer.toString("hex");
      return buffer.toString("utf8");
    };

    const normalizeEncoding = (encoding) => String(encoding || "utf-8").toLowerCase().replace("utf16le", "utf-16le");

    const iconv = {
      decode: async (data, encoding) => {
        const targetEncoding = normalizeEncoding(encoding);
        if (targetEncoding === "utf-16le" || targetEncoding === "utf-8" || targetEncoding === "gbk") {
          return new TextDecoder(targetEncoding).decode(toBuffer(data));
        }
        throw new Error("不支持的解码格式: " + encoding);
      },
      encode: async (data, encoding) => {
        const targetEncoding = normalizeEncoding(encoding);
        if (targetEncoding === "utf-8") return new Uint8Array(Buffer.from(String(data), "utf8"));
        if (targetEncoding === "utf-16le") return new Uint8Array(Buffer.from(String(data), "utf16le"));
        if (targetEncoding === "latin1" || targetEncoding === "binary") return new Uint8Array(Buffer.from(String(data), "latin1"));
        throw new Error("不支持的编码格式: " + encoding);
      },
    };

    const zlibApi = {
      inflate: async (data, encoding = "binary", options = {}) => {
        const finishFlush = options && options.finishFlush === "Z_SYNC_FLUSH"
          ? zlib.constants.Z_SYNC_FLUSH
          : zlib.constants.Z_FINISH;
        const output = zlib.inflateSync(toBuffer(data), { finishFlush });
        return encoding === "utf-8" ? output.toString("utf8") : new Uint8Array(output);
      },
      deflate: async (data, encoding = "binary", options = {}) => {
        const finishFlush = options && options.finishFlush === "Z_SYNC_FLUSH"
          ? zlib.constants.Z_SYNC_FLUSH
          : zlib.constants.Z_FINISH;
        const output = zlib.deflateSync(toBuffer(data), { finishFlush });
        return encoding === "base64" ? output.toString("base64") : new Uint8Array(output);
      },
      gzip: async (data, encoding = "binary") => {
        const output = zlib.gzipSync(toBuffer(data));
        return encoding === "base64" ? output.toString("base64") : new Uint8Array(output);
      },
      gunzip: async (data, encoding = "binary") => {
        const output = zlib.gunzipSync(toBuffer(data));
        return encoding === "utf-8" ? output.toString("utf8") : new Uint8Array(output);
      },
    };

    const storage = {
      writeFile: async (relative, data) => {
        const target = safeStoragePath(relative);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, typeof data === "string" ? data : toBuffer(data));
      },
      readFile: async (relative, encoding = "utf-8") => {
        const target = safeStoragePath(relative);
        const data = fs.readFileSync(target);
        return encoding === "utf-8" ? data.toString("utf8") : new Uint8Array(data);
      },
      removeFile: async (relative) => {
        fs.rmSync(safeStoragePath(relative), { force: true, recursive: true });
      },
      fileExists: async (relative) => fs.existsSync(safeStoragePath(relative)),
      listFiles: async (relative = "") => {
        const target = safeStoragePath(relative || ".");
        if (!fs.existsSync(target)) return [];
        return fs.readdirSync(target);
      },
      statFile: async (relative) => {
        const target = safeStoragePath(relative);
        const stat = fs.statSync(target);
        return {
          isFile: stat.isFile(),
          size: stat.size,
          createTime: stat.birthtimeMs,
          updateTime: stat.mtimeMs,
        };
      },
    };

    const configuration = {
      getConfigs: async (keys) => (Array.isArray(keys) ? keys : []).map((key) => extension.config[key]),
      setConfigs: async (values) => {
        if (!values || typeof values !== "object") return;
        const keys = Object.keys(values);
        for (const key of keys) extension.config[key] = values[key];
        saveConfig();
        notifyConfig(keys);
      },
      onConfigChanged: (callback) => {
        if (typeof callback !== "function") return () => {};
        extension.configListeners.add(callback);
        return () => extension.configListeners.delete(callback);
      },
    };

    const command = {
      registerCommand: async (name, callback) => {
        if (typeof name !== "string" || typeof callback !== "function") throw new Error("无效的命令");
        extension.commands.set(name, callback);
        return () => extension.commands.delete(name);
      },
      executeCommand: async (name, ...args) => {
        const callback = extension.commands.get(name);
        if (!callback) throw new Error("命令不存在: " + name);
        return callback(...args);
      },
      getCommands: async () => Array.from(extension.commands.keys()),
    };

    const appApi = {
      showMessage: async (message) => {
        this.log(`[${extension.id}] ${message}`);
        return 0;
      },
      showInputDialog: async () => "",
      showOpenDialog: async () => [],
      showSaveDialog: async () => "",
      readOpenDialogFile: async () => {
        throw new Error("当前宿主不支持文件选择");
      },
      writeSaveDialogFile: async () => {
        throw new Error("当前宿主不支持文件保存");
      },
    };

    const musicUtils = {
      createProxyUrl: async (url) => String(url || ""),
      writeProxyCache: async (fileName, data) => {
        const target = path.join(dataDir, "cache", safeRelativePath(fileName || "cache.bin"));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, toBuffer(data));
        return target;
      },
    };

    const api = {
      env: {
        version: ENGINE_VERSION,
        platform: process.platform,
        arch: process.arch,
        locale: this.locale,
        clientType: "desktop",
        i18nMessages: extension.i18n,
      },
      app: appApi,
      musicUtils,
      request,
      t: translate,
      logcat: {
        debug: (...args) => this.log(`[${extension.id}] ${args.map(String).join(" ")}`),
        info: (...args) => this.log(`[${extension.id}] ${args.map(String).join(" ")}`),
        warn: (...args) => this.log(`[${extension.id}] WARN ${args.map(String).join(" ")}`),
        error: (...args) => this.log(`[${extension.id}] ERROR ${args.map(String).join(" ")}`),
      },
      storage,
      configuration,
      registerResourceAction: (actions) => {
        if (!actions || typeof actions !== "object") return;
        extension.actions = { ...(extension.actions || {}) };
        for (const [name, fn] of Object.entries(actions)) {
          if (typeof fn === "function") extension.actions[name] = fn;
        }
      },
      registerListProviderAction: (actions) => {
        if (!actions || typeof actions !== "object") return;
        extension.listActions = { ...(extension.listActions || {}) };
        for (const [name, fn] of Object.entries(actions)) {
          if (typeof fn === "function") extension.listActions[name] = fn;
        }
      },
      utils: {
        crypto: cryptoApi,
        iconv,
        zlib: zlibApi,
        dataConverter,
      },
      command,
      constants: {
        storageDir: dataDir,
        extensionDir: extension.dir,
      },
      setTimeout: trackedTimeout,
      setInterval: trackedInterval,
      clearTimeout: (timer) => {
        extension.timers.delete(timer);
        clearTimeout(timer);
      },
      clearInterval: (timer) => {
        extension.timers.delete(timer);
        clearInterval(timer);
      },
    };

    return api;
  }

  async loadExtension(extension) {
    if (!extension || extension.loaded) return extension;
    if (extension.manifest.target_engine && compareVersions(extension.manifest.target_engine, ENGINE_VERSION) > 0) {
      extension.error = `扩展需要引擎 ${extension.manifest.target_engine}，当前为 ${ENGINE_VERSION}`;
      this.log(`[${extension.id}] ${extension.error}`);
      return extension;
    }

    const translate = this.createTranslator(extension);
    const api = this.createExtensionApi(extension, translate);
    const sandbox = {
      require: (name) => {
        if (name === "any-listen") return api;
        throw new Error("扩展宿主不支持模块: " + name);
      },
      module: { exports: {} },
      exports: {},
      console: {
        log: (...args) => this.log(`[${extension.id}] ${args.map(String).join(" ")}`),
        info: (...args) => this.log(`[${extension.id}] ${args.map(String).join(" ")}`),
        warn: (...args) => this.log(`[${extension.id}] WARN ${args.map(String).join(" ")}`),
        error: (...args) => this.log(`[${extension.id}] ERROR ${args.map(String).join(" ")}`),
      },
      Buffer,
      process: {
        platform: process.platform,
        arch: process.arch,
        env: {},
        versions: {},
      },
      setTimeout: api.setTimeout,
      clearTimeout: api.clearTimeout,
      setInterval: api.setInterval,
      clearInterval: api.clearInterval,
      queueMicrotask,
      URL,
      URLSearchParams,
      TextEncoder,
      TextDecoder,
      AbortController,
      AbortSignal,
      Blob,
      FormData,
      fetch: extension.manifest.grant && extension.manifest.grant.includes("internet") ? fetch : undefined,
      atob: (value) => Buffer.from(String(value), "base64").toString("binary"),
      btoa: (value) => Buffer.from(String(value), "binary").toString("base64"),
      crypto: globalThis.crypto,
      performance,
      structuredClone,
    };

    const context = vm.createContext(sandbox, {
      codeGeneration: { strings: false, wasm: false },
    });
    vm.runInContext("globalThis.self = globalThis; globalThis.global = globalThis;", context);

    try {
      const entry = path.join(extension.dir, extension.manifest.main || "main.js");
      const code = fs.readFileSync(entry, "utf8");
      vm.runInContext(code, context, { filename: entry, timeout: 15000 });
      await sleep(80);
      extension.context = context;
      extension.api = api;
      extension.loaded = true;
      extension.error = "";
      this.log(`[${extension.id}] 已加载 ${extension.version}，动作: ${Object.keys(extension.actions || {}).join(", ") || "无"}`);
    } catch (error) {
      extension.loaded = false;
      extension.error = error && error.message ? error.message : String(error);
      extension.context = null;
      extension.api = null;
      this.log(`[${extension.id}] 加载失败: ${extension.error}`);
    }
    return extension;
  }

  unloadExtension(extension) {
    if (!extension) return;
    for (const timer of extension.timers) {
      clearTimeout(timer);
      clearInterval(timer);
    }
    extension.timers.clear();
    extension.configListeners.clear();
    extension.context = null;
    extension.api = null;
    extension.actions = null;
    extension.listActions = null;
    extension.commands.clear();
    extension.loaded = false;
  }

  extensionInfo(extension) {
    const translate = this.createTranslator(extension);
    const sources = [];
    const contributed = extension.manifest && extension.manifest.contributes && extension.manifest.contributes.resource;
    if (Array.isArray(contributed)) {
      for (const item of contributed) {
        if (!item || !item.id) continue;
        sources.push({
          id: String(item.id),
          name: translate(item.name || item.id),
          actions: Array.isArray(item.resource) ? item.resource.slice() : [],
        });
      }
    }
    return {
      id: extension.id,
      name: translate(extension.name),
      version: extension.version,
      description: translate(extension.description),
      author: extension.author,
      homepage: extension.homepage,
      license: extension.license,
      enabled: !!extension.enabled,
      loaded: !!extension.loaded,
      error: extension.error || "",
      sources,
    };
  }

  async listExtensions() {
    await this.ensureInit();
    return this.extensions.map((extension) => this.extensionInfo(extension));
  }

  async getSources() {
    await this.ensureInit();
    const map = new Map();
    for (const extension of this.extensions) {
      if (!extension.enabled || !extension.loaded) continue;
      const contributed = extension.manifest && extension.manifest.contributes && extension.manifest.contributes.resource;
      if (!Array.isArray(contributed)) continue;
      const translate = this.createTranslator(extension);
      for (const item of contributed) {
        if (!item || !item.id) continue;
        const id = String(item.id);
        const existing = map.get(id);
        if (!existing) {
          map.set(id, {
            id,
            name: translate(item.name || item.id),
            actions: new Set(Array.isArray(item.resource) ? item.resource : []),
            extensions: [extension.id],
          });
        } else {
          for (const action of item.resource || []) existing.actions.add(action);
          existing.extensions.push(extension.id);
        }
      }
    }
    const order = { kg: 1, kw: 2, wy: 3, tx: 4, mg: 5 };
    return Array.from(map.values())
      .map((item) => ({
        id: item.id,
        name: item.name,
        actions: Array.from(item.actions),
        extensions: item.extensions,
      }))
      .sort((a, b) => (order[a.id] || 99) - (order[b.id] || 99) || a.name.localeCompare(b.name, "zh-CN"));
  }

  supportsAction(extension, action, source) {
    if (!extension || !extension.loaded) return false;
    if (!extension.actions || typeof extension.actions[action] !== "function") return false;
    if (!source) return true;
    const contributed = extension.manifest && extension.manifest.contributes && extension.manifest.contributes.resource;
    if (!Array.isArray(contributed)) return false;
    // manifest 只声明部分动作时，扩展仍可能注册了额外动作（如 songlistDetail / topSongsDetail）
    return contributed.some((item) => item && item.id === source);
  }

  async resourceAction(action, params = {}) {
    await this.ensureInit();
    const source = params.source ? String(params.source) : "";
    const candidates = [];
    const pushCandidate = (extension) => {
      if (extension && !candidates.includes(extension)) candidates.push(extension);
    };

    if (params.extensionId) {
      const target = this.extensions.find((extension) => extension.id === params.extensionId);
      if (target && target.enabled && !target.loaded) await this.loadExtension(target);
      if (this.supportsAction(target, action, source)) pushCandidate(target);
    }
    for (const extension of this.extensions) {
      if (this.supportsAction(extension, action, source)) pushCandidate(extension);
    }
    for (const extension of this.extensions) {
      if (!extension.enabled || !extension.loaded || !extension.actions) continue;
      if (typeof extension.actions[action] !== "function") continue;
      if (!source) pushCandidate(extension);
    }

    if (!candidates.length) {
      throw new Error(`没有可用的扩展提供 ${action}，请先安装并启用扩展`);
    }

    let lastError = null;
    for (const extension of candidates) {
      try {
        const fn = extension.actions && extension.actions[action];
        if (typeof fn !== "function") continue;
        const timeout = new Promise((_, reject) => {
          const timer = setTimeout(() => reject(new Error("扩展响应超时")), 30000);
          timer.unref?.();
        });
        const result = await Promise.race([
          Promise.resolve().then(() => fn({ ...params, extensionId: extension.id })),
          timeout,
        ]);
        if (result === undefined || result === null) continue;
        if (action === "musicSearch") {
          const list = Array.isArray(result.list) ? result.list : [];
          return {
            list,
            total: Number(result.total) || list.length,
            page: Number(result.page) || Number(params.page) || 1,
            limit: Number(result.limit) || Number(params.limit) || 30,
            extensionId: extension.id,
          };
        }
        return result;
      } catch (error) {
        lastError = error;
        this.log(`[${extension.id}] ${action} 失败: ${error && error.message ? error.message : error}`);
      }
    }
    throw lastError || new Error(`扩展未能完成 ${action}`);
  }

  async searchMusic(params) {
    await this.ensureInit();
    return this.resourceAction("musicSearch", params);
  }

  async setExtensionEnabled(id, enabled) {
    await this.ensureInit();
    const extension = this.extensions.find((item) => item.id === id);
    if (!extension) throw new Error("扩展不存在: " + id);
    extension.enabled = !!enabled;
    this.state.extensions[id] = { enabled: !!enabled };
    this.saveState();
    if (extension.enabled) {
      await this.loadExtension(extension);
    } else {
      this.unloadExtension(extension);
    }
    return this.extensionInfo(extension);
  }

  async getStoreList() {
    const now = Date.now();
    if (this.storeCache && now - this.storeCacheAt < 10 * 60 * 1000) return this.storeCache;
    let buffer;
    try {
      buffer = await this.fetchBuffer(STORE_LIST_URL, 8000);
    } catch (error) {
      this.log(`官方清单下载失败，改用 GitHub API: ${error.message}`);
      buffer = await this.fetchBuffer(STORE_LIST_API, 20000, { Accept: "application/vnd.github.raw+json" });
    }
    const data = JSON.parse(buffer.toString("utf8"));
    if (!data || !Array.isArray(data.all)) throw new Error("扩展商店数据格式不正确");
    this.storeCache = data.all;
    this.storeCacheAt = now;
    return this.storeCache;
  }

  async fetchBuffer(url, timeout = 30000, headers = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const response = await this.storeFetch(url, {
        headers: { "User-Agent": DEFAULT_UA, ...headers },
        redirect: "follow",
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`下载失败：HTTP ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      if (controller.signal.aborted) throw new Error("连接官方扩展商店超时，请检查网络或系统代理");
      if (error instanceof TypeError || /net::ERR_|fetch failed/i.test(error.message)) {
        this.log(`商店网络请求失败: ${error.message}`);
        throw new Error("无法连接官方扩展商店，请检查网络或系统代理");
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async installFromStore(id) {
    await this.ensureInit();
    const list = await this.getStoreList();
    const item = list.find((entry) => entry && entry.id === id);
    if (!item) throw new Error("扩展商店中未找到: " + id);
    if (!item.download_url) throw new Error("扩展缺少下载地址");
    const buffer = await this.fetchBuffer(item.download_url, 60000);
    if (buffer.length > MAX_EXTENSION_BYTES) throw new Error("扩展包过大");
    if (item.sha256) {
      const digest = crypto.createHash("sha256").update(buffer).digest("hex");
      if (digest.toLowerCase() !== String(item.sha256).toLowerCase()) {
        throw new Error("扩展包校验失败（SHA256 不匹配）");
      }
    }
    return this.installFromBuffer(buffer, item.id);
  }

  async installFromFile(filePath) {
    await this.ensureInit();
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) throw new Error("请选择 .alix 扩展文件");
    if (stat.size > MAX_EXTENSION_BYTES) throw new Error("扩展包过大");
    const buffer = fs.readFileSync(filePath);
    return this.installFromBuffer(buffer, filePath);
  }

  async installFromBuffer(buffer, sourceLabel) {
    // .alix 可能是 gzip 压缩的 tar；其内部再包含 gzip 的 ext.tgz
    let outerBuffer = buffer;
    if (buffer.length >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b) {
      outerBuffer = zlib.gunzipSync(buffer);
    }

    const outerEntries = parseTar(outerBuffer);
    const extEntry = outerEntries.find((entry) => /(^|\/)ext\.tgz$/i.test(entry.name));
    let innerBuffer;
    if (extEntry) {
      innerBuffer = zlib.gunzipSync(extEntry.data);
    } else if (outerEntries.some((entry) => safeRelativePath(entry.name) === "manifest.json")) {
      innerBuffer = outerBuffer;
    } else {
      throw new Error("不是有效的 .alix 扩展包（缺少 ext.tgz）");
    }

    const entries = parseTar(innerBuffer);
    const manifestEntry = entries.find((entry) => safeRelativePath(entry.name) === "manifest.json");
    if (!manifestEntry) throw new Error("扩展包缺少 manifest.json");
    const manifest = JSON.parse(manifestEntry.data.toString("utf8"));
    const id = String(manifest.id || "").trim();
    if (!id || !/^[A-Za-z0-9._-]+$/.test(id)) throw new Error("扩展 id 不合法");
    if (manifest.target_engine && compareVersions(manifest.target_engine, ENGINE_VERSION) > 0) {
      throw new Error(`扩展需要引擎 ${manifest.target_engine}，当前为 ${ENGINE_VERSION}`);
    }

    const existing = this.extensions.find((extension) => extension.id === id);
    if (existing) this.unloadExtension(existing);

    const destination = path.join(this.root, id);
    fs.rmSync(destination, { recursive: true, force: true });
    fs.mkdirSync(destination, { recursive: true });
    extractTarEntries(entries, destination);

    const extension = this.parseExtensionDir(destination);
    extension.enabled = true;
    this.state.extensions[id] = {
      enabled: true,
      installedAt: Date.now(),
      source: String(sourceLabel || ""),
    };
    this.saveState();

    if (existing) {
      const index = this.extensions.indexOf(existing);
      if (index >= 0) this.extensions.splice(index, 1, extension);
    } else {
      this.extensions.push(extension);
    }

    await this.loadExtension(extension);
    this.log(`[${id}] 扩展已安装: ${extension.name} ${extension.version}`);
    return this.extensionInfo(extension);
  }

  async getStoreItem(id) {
    const list = await this.getStoreList();
    return list.find((entry) => entry && entry.id === id) || null;
  }

  dispose() {
    for (const extension of this.extensions) this.unloadExtension(extension);
  }
}

module.exports = {
  ExtensionHost,
  ENGINE_VERSION,
  parseTar,
  safeRelativePath,
};
