import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A small controlled website for integration tests (no external network needed).
 */
const page = (title: string, body: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;

const ROUTES: Record<string, (req: IncomingMessage, res: ServerResponse, body: string) => void> = {
  '/': (_q, res) =>
    html(
      res,
      page(
        'Fixture Home',
        `<header><h1>Fixture Home</h1><nav><a href="/form">Form page</a> <a href="/second">Second page</a> <a href="/popup">Popup page</a></nav></header>
         <main>
           <p id="intro">Welcome to the fixture site. This text is visible.</p>
           <p style="display:none">This text is hidden.</p>
           <button id="counter" onclick="this.dataset.count=(+this.dataset.count||0)+1; document.getElementById('count').textContent=this.dataset.count">Increment</button>
           <span id="count">0</span>
           <button id="delayed" onclick="setTimeout(()=>{const p=document.createElement('p');p.id='late';p.textContent='Appeared later';document.body.appendChild(p)},300)">Show later</button>
           <div id="hover-target" onmouseenter="document.getElementById('tip').hidden=false">Hover me</div>
           <div id="tip" hidden>Tooltip visible</div>
           <button onclick="alert('hello alert')">Alert</button>
           <button onclick="document.getElementById('confirm-result').textContent = confirm('Proceed?') ? 'yes' : 'no'">Confirm</button>
           <span id="confirm-result"></span>
           <img src="/pixel.png" alt="Fixture logo">
           <button data-testid="dup">Duplicate</button><button data-testid="dup">Duplicate</button>
           <div style="height:3000px">tall</div>
           <footer id="bottom">Bottom of page</footer>
           <script>console.log('fixture loaded'); console.error('fixture error message');</script>
         </main>`,
      ),
    ),
  '/second': (_q, res) => html(res, page('Second Page', '<h1>Second</h1><a href="/">Back home</a>')),
  '/form': (_q, res) =>
    html(
      res,
      page(
        'Form Page',
        `<form id="f" method="post" action="/submit">
           <label for="name">Full name</label><input id="name" name="name" placeholder="Your name">
           <label>Email <input type="email" name="email"></label>
           <label for="pw">Password</label><input id="pw" type="password" name="password">
           <label for="color">Color</label>
           <select id="color" name="color"><option value="r">Red</option><option value="g">Green</option><option value="b">Blue</option></select>
           <label><input type="checkbox" name="agree"> I agree</label>
           <label for="file">Attachment</label><input id="file" type="file" name="file">
           <textarea name="notes" aria-label="Notes"></textarea>
           <input id="typing" aria-label="Typing field" oninput="document.getElementById('keys').textContent=this.value.length">
           <span id="keys">0</span>
           <button type="submit">Send</button>
           <button type="button" id="plain">Not a submit</button>
         </form>`,
      ),
    ),
  '/submit': (req, res, body) => {
    if (req.method !== 'POST') return html(res, page('Wrong', 'GET not allowed'), 405);
    const params = new URLSearchParams(body);
    html(res, page('Submitted', `<h1>Thanks ${escape(params.get('name') ?? '')}</h1><p id="color">${escape(params.get('color') ?? '')}</p>`));
  },
  '/popup': (_q, res) => html(res, page('Popup Opener', '<a href="/second" target="_blank">Open in new tab</a>')),
  '/login': (_q, res) => {
    res.setHeader('Set-Cookie', ['fixture_session=secret-token-value; Path=/; HttpOnly']);
    html(res, page('Logged In', '<h1>Logged in</h1><script>localStorage.setItem("pref","dark")</script>'));
  },
  '/whoami': (req, res) => {
    const loggedIn = /fixture_session=secret-token-value/.test(req.headers.cookie ?? '');
    html(res, page('Who Am I', `<p id="status">${loggedIn ? 'authenticated' : 'anonymous'}</p><p id="pref"></p><script>document.getElementById('pref').textContent=localStorage.getItem('pref')||'none'</script>`));
  },
  '/download-page': (_q, res) => html(res, page('Downloads', '<a href="/file.txt" download>Get file</a>')),
  '/file.txt': (_q, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Disposition': 'attachment; filename="report.txt"' });
    res.end('fixture download contents');
  },
  '/pixel.png': (_q, res) => {
    res.writeHead(200, { 'Content-Type': 'image/png' });
    res.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
  },
};

function escape(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function html(res: ServerResponse, body: string, status = 200): void {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(body);
}

export interface FixtureServer {
  url: (p?: string) => string;
  /** Requests seen by the server, for asserting what the browser actually sent. */
  requests: Array<{ method: string; path: string }>;
  close(): Promise<void>;
}

export async function startFixtureServer(): Promise<FixtureServer> {
  const requests: FixtureServer['requests'] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const u = new URL(req.url ?? '/', 'http://localhost');
      requests.push({ method: req.method ?? 'GET', path: u.pathname });
      if (u.pathname === '/redirect') {
        res.writeHead(302, { Location: u.searchParams.get('to') ?? '/' });
        return res.end();
      }
      const handler = ROUTES[u.pathname];
      if (!handler) return html(res, page('Not Found', 'missing'), 404);
      handler(req, res, Buffer.concat(chunks).toString('utf8'));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: (p = '/') => `http://127.0.0.1:${port}${p}`,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
