// Kleine Beispiel-App für den Playwright-Test der Vorschau (apps/web/e2e/preview.spec.ts): statischer Node-Server ohne Abhängigkeiten.
// Lauscht auf HOST:PORT aus der Umgebung (wie die Vorschau sie setzt). Die Seite /external versucht, einen fremden Host zu laden:
// Der Browser der Vorschau muss das blockieren.
import { createServer } from "node:http";

const page = (title, body) => `<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>
<style>body{font-family:sans-serif;margin:0;padding:1rem}.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:1rem}.card{background:#eef;padding:2rem;border-radius:8px}@media(max-width:600px){.grid{grid-template-columns:1fr}}</style></head>
<body><h1>${title}</h1>${body}</body></html>`;

const routes = {
  "/": page("Start", '<div class="grid"><div class="card">A</div><div class="card">B</div><div class="card">C</div></div>'),
  "/settings": page("Einstellungen", '<form><label>Name <input value="Quine"></label></form><div class="grid"><div class="card">Allgemein</div><div class="card">Konto</div><div class="card">Sicherheit</div></div>'),
  "/external": page("Extern", '<img src="http://example.invalid/pixel.png" alt=""><p>Fremde Hosts werden blockiert.</p>'),
};

const host = process.env.HOST ?? "127.0.0.1";
const port = Number(process.env.PORT ?? 3000);
createServer((req, res) => {
  const path = new URL(req.url ?? "/", "http://x").pathname;
  const body = routes[path];
  res.writeHead(body ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
  res.end(body ?? page("Nicht gefunden", "<p>404</p>"));
}).listen(port, host, () => console.log(`preview-app auf ${host}:${port}`));
