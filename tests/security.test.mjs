import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "render.mjs");
const PAGE = `<!doctype html><body><h1 id="t">start</h1><script src="app.js"></script></body>`;

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "h2v-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const dir = path.join(root, "scene");
  const sibling = path.join(root, "scene-other");
  fs.mkdirSync(dir);
  fs.mkdirSync(sibling);
  fs.writeFileSync(path.join(dir, "index.html"), PAGE);
  fs.writeFileSync(path.join(dir, "app.js"), `document.getElementById("t").textContent = "ready";`);
  fs.writeFileSync(path.join(dir, "my asset.txt"), "asset");
  fs.writeFileSync(path.join(dir, ".hidden.txt"), "hidden");
  fs.writeFileSync(path.join(sibling, "note.txt"), "outside");
  return { root, dir, out: path.join(root, "out.mp4") };
}

function render(t, { dir, out }, { cwd, env, duration = "3" } = {}) {
  const child = spawn(process.execPath,
    [SCRIPT, dir, "--duration", duration, "--fps", "5", "--width", "320", "--height", "240", "--out", out],
    { cwd, env: { ...process.env, ...env } });
  t.after(() => child.kill());
  let log = "";
  const onData = (d) => { log += d; };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  const done = new Promise((resolve) => child.on("close", (code) => resolve({ code, log })));
  const port = new Promise((resolve, reject) => {
    child.stdout.on("data", () => {
      const m = log.match(/open\s+http:\/\/127\.0\.0\.1:(\d+)\//);
      if (m) resolve(+m[1]);
    });
    done.then(() => reject(new Error("exited before serving:\n" + log)));
  });
  port.catch(() => {});
  return { port, done };
}

// Raw request: fetch() and new URL() would normalize the paths under test.
function get(port, rawPath, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, path: rawPath, headers }, (res) => {
      let body = "";
      res.on("data", (d) => { body += d; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
    }).on("error", reject);
  });
}

test("assets inside the folder load", async (t) => {
  const { port, done } = render(t, fixture(t));
  const p = await port;
  assert.equal((await get(p, "/")).body, PAGE);
  assert.equal((await get(p, "/my%20asset.txt?v=1")).body, "asset");
  assert.equal((await get(p, "/missing.txt")).status, 404);
  const { code, log } = await done;
  assert.equal(code, 0, log);
});

test("a sibling folder sharing the name prefix is refused", async (t) => {
  const p = await render(t, fixture(t)).port;
  for (const target of ["/..%2fscene-other/note.txt", "/../scene-other/note.txt", "/..%5cscene-other%5cnote.txt"]) {
    const r = await get(p, target);
    assert.notEqual(r.status, 200, target);
    assert.ok(!r.body.includes("outside"), target);
  }
});

test("dotfiles are refused", async (t) => {
  const p = await render(t, fixture(t)).port;
  assert.equal((await get(p, "/.hidden.txt")).status, 403);
});

test("dotfiles are refused under their Windows short name", { skip: process.platform !== "win32" }, async (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.dir, ".settings"));
  fs.writeFileSync(path.join(f.dir, ".settings", "plain.txt"), "hidden");
  fs.writeFileSync(path.join(f.dir, "real~1.txt"), "asset");
  const shortName = (p) => spawnSync("cmd.exe", ["/d", "/s", "/c", `"for %I in ("${p}") do @echo %~snxI"`],
    { encoding: "utf8", windowsVerbatimArguments: true }).stdout.trim();
  const file = shortName(path.join(f.dir, ".hidden.txt"));
  const folder = shortName(path.join(f.dir, ".settings"));
  if (!file.includes("~") || !folder.includes("~")) return t.skip("this drive has no short names");
  const p = await render(t, f).port;
  for (const target of [`/${file}`, `/${file.toLowerCase()}`, `/${folder}/plain.txt`]) {
    const r = await get(p, target);
    assert.notEqual(r.status, 200, target);
    assert.ok(!r.body.includes("hidden"), target);
  }
  assert.equal((await get(p, "/real~1.txt")).body, "asset");
});

test("other origins cannot read responses", async (t) => {
  const p = await render(t, fixture(t)).port;
  const r = await get(p, "/app.js", { origin: "https://example.com" });
  assert.equal(r.headers["access-control-allow-origin"], undefined);
});

test("a foreign Host header is refused", async (t) => {
  const p = await render(t, fixture(t)).port;
  assert.equal((await get(p, "/app.js", { host: "example.com" })).status, 403);
});

test("malformed paths do not stop the render", async (t) => {
  const f = fixture(t);
  const { port, done } = render(t, f);
  const p = await port;
  assert.equal((await get(p, "/%E0%A4%A")).status, 400);
  assert.equal((await get(p, "/%00")).status, 400);
  const { code, log } = await done;
  assert.equal(code, 0, log);
  assert.ok(fs.statSync(f.out).size > 0);
});

test("the browser runs with its sandbox", async (t) => {
  const { done } = render(t, fixture(t), { duration: "0.4", env: { DEBUG: "pw:browser" } });
  const { code, log } = await done;
  assert.equal(code, 0, log);
  assert.match(log, /<launching>/);
  if (log.includes("sandbox is not available")) return t.skip("no sandbox support on this host");
  assert.ok(!log.includes("--no-sandbox"), "launched with --no-sandbox");
});

test("ffmpeg is never taken from the working directory", { skip: process.platform !== "win32" }, async (t) => {
  const f = fixture(t);
  // A renamed node.exe rejects "-version", so picking it up fails the run.
  fs.copyFileSync(process.execPath, path.join(f.root, "ffmpeg.exe"));
  // Windows searches the working directory first unless this variable is set, as some shells do.
  const env = { NoDefaultCurrentDirectoryInExePath: undefined };
  const { code, log } = await render(t, f, { duration: "0.4", cwd: f.root, env }).done;
  assert.equal(code, 0, log);
});

test("frames stay private to the current user", { skip: process.platform === "win32" }, async (t) => {
  const f = fixture(t);
  const tmp = path.join(f.root, "tmp");
  fs.mkdirSync(tmp);
  const { done } = render(t, f, { env: { TMPDIR: tmp } });
  let mode;
  const timer = setInterval(() => {
    const d = fs.readdirSync(tmp).find((n) => n.startsWith("h2v-frames-"));
    if (d && fs.readdirSync(path.join(tmp, d)).length) mode = fs.statSync(path.join(tmp, d)).mode & 0o777;
  }, 50);
  const { code, log } = await done;
  clearInterval(timer);
  assert.equal(code, 0, log);
  assert.equal(mode, 0o700);
});
