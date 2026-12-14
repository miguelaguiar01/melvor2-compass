// Renders icon.svg (our own art) into melvor-compass.ico (16-256 px) and melvor-compass.png.
// Run with Electron:  node_modules\electron\dist\electron.exe tools\make-icon.js
const { app, BrowserWindow } = require("electron");
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
const SIZES = [16, 20, 24, 32, 40, 48, 64, 256];

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { offscreen: true } });
  await win.loadURL("data:text/html,<body></body>");
  const svg = fs.readFileSync(path.join(root, "icon.svg"), "utf8");
  const src = "data:image/svg+xml;base64," + Buffer.from(svg).toString("base64");
  const pngs = await win.webContents.executeJavaScript(`new Promise((done) => {
    const img = new Image();
    img.onload = () => done(${JSON.stringify(SIZES)}.map((s) => {
      const c = document.createElement("canvas"); c.width = c.height = s;
      const g = c.getContext("2d"); g.imageSmoothingQuality = "high"; g.drawImage(img, 0, 0, s, s);
      return c.toDataURL("image/png").split(",")[1];
    }));
    img.onerror = () => done(null);
    img.src = ${JSON.stringify(src)};
  })`);
  if (!pngs) { console.error("could not draw icon.svg"); app.exit(1); return; }
  const bufs = pngs.map((b) => Buffer.from(b, "base64"));
  // .ico: header, one directory entry per size, then the PNG images
  const head = Buffer.alloc(6); head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(bufs.length, 4);
  let off = 6 + 16 * bufs.length;
  const dir = bufs.map((b, i) => {
    const e = Buffer.alloc(16), s = SIZES[i];
    e.writeUInt8(s >= 256 ? 0 : s, 0); e.writeUInt8(s >= 256 ? 0 : s, 1);
    e.writeUInt16LE(1, 4); e.writeUInt16LE(32, 6); e.writeUInt32LE(b.length, 8); e.writeUInt32LE(off, 12);
    off += b.length; return e;
  });
  fs.writeFileSync(path.join(root, "melvor-compass.ico"), Buffer.concat([head, ...dir, ...bufs]));
  fs.writeFileSync(path.join(root, "melvor-compass.png"), bufs[bufs.length - 1]);
  console.log("wrote melvor-compass.ico (" + SIZES.join(", ") + " px) and melvor-compass.png");
  app.exit(0);
});
