import http from 'node:http';
import type { AddressInfo } from 'node:net';
import zlib from 'node:zlib';

export type ProxyMode = 'ok' | '503' | '401' | 'forward';

export interface CapturedOtlpRequest {
  url: string;
  headers: http.IncomingHttpHeaders;
  bodyBytes: number;
  bodyText: string;
}

export class OtlpProxyServer {
  private server: http.Server | null = null;
  mode: ProxyMode = 'ok';
  requests: CapturedOtlpRequest[] = [];
  private targetBaseUrl?: string;

  constructor(targetBaseUrl?: string) {
    this.targetBaseUrl = targetBaseUrl;
    if (targetBaseUrl) {
      this.mode = 'forward';
    }
  }

  async start(): Promise<string> {
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', async () => {
        const buf = Buffer.concat(chunks);
        const encoding = String(req.headers['content-encoding'] ?? '').toLowerCase();
        let decodedText: string;
        try {
          decodedText =
            encoding.includes('gzip') && buf.length > 0
              ? zlib.gunzipSync(buf).toString('utf8')
              : buf.toString('utf8');
        } catch {
          decodedText = buf.toString('utf8');
        }
        this.requests.push({
          url: req.url ?? '',
          headers: req.headers,
          bodyBytes: buf.length,
          bodyText: decodedText,
        });

        if (this.mode === '503') {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Injected 503' }));
          return;
        }
        if (this.mode === '401') {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Injected 401' }));
          return;
        }
        if (this.mode === 'forward' && this.targetBaseUrl) {
          try {
            const upstream = await fetch(`${this.targetBaseUrl}${req.url}`, {
              method: req.method,
              headers: {
                'content-type': req.headers['content-type'] ?? 'application/x-protobuf',
                ...(req.headers['content-encoding']
                  ? { 'content-encoding': String(req.headers['content-encoding']) }
                  : {}),
                ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}),
              },
              body: buf,
            });
            const text = await upstream.text();
            res.writeHead(upstream.status, { 'content-type': 'application/json' });
            res.end(text);
          } catch (err) {
            res.writeHead(502, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: String(err) }));
          }
          return;
        }

        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ partialSuccess: {} }));
      });
    });

    await new Promise<void>((resolve) => {
      this.server!.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${addr.port}`;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve, reject) => {
      this.server!.close((err) => (err ? reject(err) : resolve()));
    });
    this.server = null;
  }
}
