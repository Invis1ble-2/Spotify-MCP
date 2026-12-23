import crypto from 'node:crypto';
import http from 'node:http';
import { WebSocketServer } from 'ws';
import { COMPAT_CACHE_FILE, DEFAULT_HOST, DEFAULT_PORT } from './config.mjs';
import { mergeRuntimeCompatReport, scanSpotifyBundles } from './bundle-scanner.mjs';

const ALLOWED_ORIGINS = new Set([
  'https://xpui.app.spotify.com',
  'http://xpui.app.spotify.com',
]);

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function isSpotifyOrigin(origin) {
  if (!origin) return false;
  if (ALLOWED_ORIGINS.has(origin)) return true;
  if (origin.startsWith('spotify:')) return true;
  return false;
}

export function isAllowedOrigin(origin) {
  // Non-browser local clients (e.g., local CLI / test client) omit Origin;
  // Spotify CEF sends https://xpui.app.spotify.com or spotify://...
  if (!origin) return true;
  return isSpotifyOrigin(origin);
}

export class SpicetifyBridge {
  constructor(options = {}) {
    this.host = options.host || DEFAULT_HOST;
    this.port = options.port ?? DEFAULT_PORT;
    this.token = options.token;
    this.requireWsToken =
      options.requireWsToken ?? process.env.SPICETIFY_MCP_REQUIRE_TOKEN === '1';
    this.requestTimeoutMs = options.requestTimeoutMs || 15000;
    this.compatCacheFile = options.compatCacheFile !== undefined ? options.compatCacheFile : COMPAT_CACHE_FILE;

    const shouldScan = options.graphqlHashes === undefined || options.metadataKinds === undefined;
    const scanned = shouldScan ? scanSpotifyBundles({ cacheFile: this.compatCacheFile }) : null;
    this.graphqlHashes = options.graphqlHashes ?? scanned.graphqlHashes;
    this.metadataKinds = options.metadataKinds ?? scanned.metadataKinds;

    this.mode = 'stopped'; // 'primary' | 'relay' | 'stopped'
    this.httpServer = null;
    this.wss = null;
    this.client = null;
    this.clientMeta = null;
    this.pending = new Map();
    this.nextId = 1;
    this.heartbeatTimer = null;
  }

  get isConnected() {
    return Boolean(this.client && this.client.readyState === 1);
  }

  async start() {
    if (this.mode !== 'stopped') return this.getStatus();

    const server = http.createServer((req, res) => this.#handleHttp(req, res));
    const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });

    server.on('upgrade', (req, socket, head) => {
      const origin = req.headers.origin;
      if (!isAllowedOrigin(origin)) {
        process.stderr.write(`[spicetify-mcp] Rejected WS upgrade from disallowed origin: ${JSON.stringify(origin)}\n`);
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }

      const url = new URL(req.url || '/', `http://${this.host}:${this.port}`);
      const headerToken = req.headers['x-spicetify-mcp-token'];
      const queryToken = url.searchParams.get('token');
      const provided = typeof headerToken === 'string' ? headerToken : queryToken;

      const fromSpotify = isSpotifyOrigin(origin);
      const tokenRequired = this.requireWsToken || !fromSpotify || Boolean(provided);

      if (tokenRequired && !safeEqual(provided, this.token)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        this.#attachClient(ws);
      });
    });

    try {
      await new Promise((resolve, reject) => {
        const onError = (err) => {
          server.off('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          server.off('error', onError);
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(this.port, this.host);
      });

      this.httpServer = server;
      this.wss = wss;
      this.port = server.address().port;
      this.mode = 'primary';

      this.heartbeatTimer = setInterval(() => {
        if (this.client && this.client.readyState === 1) {
          if (this.client._alive === false) {
            this.client.terminate();
            return;
          }
          this.client._alive = false;
          this.client.ping();
        }
      }, 20000);
      this.heartbeatTimer.unref?.();

      return this.getStatus();
    } catch (err) {
      server.close();
      wss.close();

      if (err && err.code === 'EADDRINUSE' && this.port > 0) {
        const healthy = await this.#probeRelay();
        if (healthy) {
          this.mode = 'relay';
          return this.getStatus();
        }
      }
      throw err;
    }
  }

  async stop() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('Bridge server stopped'));
    }
    this.pending.clear();

    if (this.client) {
      try {
        this.client.close();
      } catch {
        // ignore
      }
      this.client = null;
      this.clientMeta = null;
    }

    if (this.wss) {
      await new Promise((resolve) => this.wss.close(() => resolve()));
      this.wss = null;
    }

    if (this.httpServer) {
      await new Promise((resolve) => this.httpServer.close(() => resolve()));
      this.httpServer = null;
    }

    this.mode = 'stopped';
  }

  getStatus() {
    return {
      ok: true,
      mode: this.mode,
      host: this.host,
      port: this.port,
      pid: process.pid,
      connected: this.isConnected,
      spotify: this.clientMeta,
      graphqlHashesLoaded: Object.keys(this.graphqlHashes),
      metadataKindsLoaded: Object.keys(this.metadataKinds || {}),
    };
  }

  async getLiveStatus() {
    if (this.mode === 'relay') {
      const remote = await this.#fetchPrimary('/health', { method: 'GET' });
      return { ...remote, mode: 'relay', relayPid: process.pid };
    }
    return this.getStatus();
  }

  async call(method, params = {}, timeoutMs = this.requestTimeoutMs) {
    if (this.mode === 'relay') {
      const res = await this.#fetchPrimary('/rpc', {
        method: 'POST',
        body: JSON.stringify({ method, params, timeoutMs }),
      });
      if (res.error) {
        throw new Error(res.error);
      }
      return res.result;
    }

    if (!this.isConnected) {
      throw new Error(
        `Spotify desktop client is not connected to Spotify MCP Bridge (ws://${this.host}:${this.port}). ` +
          'Please open Spotify Desktop and ensure the bridge is installed (`node cli.mjs install`).'
      );
    }

    const id = String(this.nextId++);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for Spotify response to "${method}" (${timeoutMs}ms)`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });

      try {
        this.client.send(JSON.stringify({ type: 'request', id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  #attachClient(ws) {
    if (this.client && this.client !== ws) {
      try {
        this.client.close(4000, 'Replaced by newer Spotify connection');
      } catch {
        // ignore
      }
    }

    this.client = ws;
    this.client._alive = true;
    this.clientMeta = { connectedAt: new Date().toISOString() };

    ws.on('pong', () => {
      ws._alive = true;
    });

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }

      if (msg.type === 'hello') {
        this.clientMeta = {
          ...this.clientMeta,
          ...(msg.meta || {}),
          lastHelloAt: new Date().toISOString(),
        };
        return;
      }

      if (msg.type === 'compat_report' && msg.report && typeof msg.report === 'object') {
        try {
          if (this.compatCacheFile) {
            const cached = mergeRuntimeCompatReport(msg.report, this.compatCacheFile);
            this.graphqlHashes = { ...cached.graphqlHashes, ...this.graphqlHashes };
            this.metadataKinds = { ...this.metadataKinds, ...cached.metadataKinds };
          } else {
            if (msg.report.graphqlHashes) {
              this.graphqlHashes = { ...msg.report.graphqlHashes, ...this.graphqlHashes };
            }
            if (msg.report.metadataKinds) {
              this.metadataKinds = { ...this.metadataKinds, ...msg.report.metadataKinds };
            }
          }
        } catch {
          // non-fatal compat cache error
        }
        return;
      }

      if (msg.type === 'response' && msg.id != null) {
        const entry = this.pending.get(String(msg.id));
        if (!entry) return;
        clearTimeout(entry.timer);
        this.pending.delete(String(msg.id));

        if (msg.error) {
          const message = typeof msg.error === 'string' ? msg.error : msg.error.message || 'Unknown Spotify error';
          entry.reject(new Error(message));
        } else {
          entry.resolve(msg.result);
        }
      }
    });

    ws.on('close', () => {
      if (this.client === ws) {
        this.client = null;
        this.clientMeta = null;
        for (const [, entry] of this.pending) {
          clearTimeout(entry.timer);
          entry.reject(new Error('Spotify extension disconnected while processing request'));
        }
        this.pending.clear();
      }
    });

    // Push auto-discovered GraphQL hashes + MetadataExtensions enum IDs
    try {
      ws.send(
        JSON.stringify({
          type: 'welcome',
          graphqlHashes: this.graphqlHashes,
          metadataKinds: this.metadataKinds,
          serverPid: process.pid,
        })
      );
    } catch {
      // ignore send errors on immediate disconnect
    }
  }

  async #handleHttp(req, res) {
    const origin = req.headers.origin;
    if (!isAllowedOrigin(origin)) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Forbidden origin' }));
      return;
    }

    const token = req.headers['x-spicetify-mcp-token'];
    if (!safeEqual(token, this.token)) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }

    const url = new URL(req.url || '/', `http://${this.host}:${this.port}`);

    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(this.getStatus()));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/rpc') {
      try {
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 8 * 1024 * 1024) {
            res.writeHead(413, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'Payload too large' }));
            return;
          }
          chunks.push(chunk);
        }
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        const result = await this.call(payload.method, payload.params, payload.timeoutMs);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ result }));
      } catch (err) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      }
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  }

  async #probeRelay() {
    try {
      const data = await this.#fetchPrimary('/health', { method: 'GET' });
      return Boolean(data && data.ok);
    } catch {
      return false;
    }
  }

  async #fetchPrimary(pathname, init) {
    const res = await fetch(`http://${this.host}:${this.port}${pathname}`, {
      ...init,
      headers: {
        'content-type': 'application/json',
        'x-spicetify-mcp-token': this.token,
        ...(init.headers || {}),
      },
    });
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error(`Invalid response from primary bridge (${res.status}): ${text}`);
    }
    if (!res.ok && !json.error) {
      throw new Error(`Primary bridge returned HTTP ${res.status}`);
    }
    return json;
  }
}

export const SpotifyBridge = SpicetifyBridge;
