import { createReadStream } from "node:fs";
import { createServer } from "node:http";
import { attachDuel } from "./server.mjs";

const assets = new Map([
  ["/index.html", "text/html; charset=utf-8"],
  ["/app.mjs", "text/javascript; charset=utf-8"],
  ["/animator.css", "text/css; charset=utf-8"],
  ["/duel/duel.css", "text/css; charset=utf-8"],
  ["/duel/client.mjs", "text/javascript; charset=utf-8"],
  ["/duel/ink.mjs", "text/javascript; charset=utf-8"],
]);

const revision = process.env.RENDER_GIT_COMMIT;

const server = createServer((request, response) => {
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { Allow: "GET, HEAD" }).end();
    return;
  }
  const route = request.url.split("?", 1)[0];
  if (route === "/healthz") {
    response.setHeader("Content-Type", "text/plain; charset=utf-8");
    response.setHeader("Cache-Control", "no-store");
    if (revision) response.setHeader("X-Animator-Backend-Revision", revision);
    response.end(request.method === "HEAD" ? undefined : "Drawing Duel is running.\n");
    return;
  }
  const asset = route === "/" ? "/index.html" : route;
  const contentType = assets.get(asset);
  if (!contentType) {
    response.writeHead(404).end();
    return;
  }
  const file = createReadStream(new URL(`../public${asset}`, import.meta.url));
  file.once("error", () => response.writeHead(404).end());
  file.once("open", () => {
    response.writeHead(200, { "Content-Type": contentType });
    if (request.method === "HEAD") {
      file.destroy();
      response.end();
    } else file.pipe(response);
  });
});

const allowedOrigins = (process.env.DUEL_ALLOWED_ORIGINS ?? "").split(",").map(origin => origin.trim()).filter(Boolean);
attachDuel(server, { allowedOrigins });
const port = Number(process.env.PORT ?? 8000);
server.listen(port, process.env.HOST ?? "0.0.0.0", () => {
  console.log(`Serving Animator and Drawing Duel on port ${server.address().port}`);
});
