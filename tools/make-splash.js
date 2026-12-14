// Renders build/splash.bmp: the picture the portable exe shows while it unpacks (a few seconds on every start).
// Run with Electron:  node_modules\electron\dist\electron.exe tools\make-splash.js
const { app, BrowserWindow } = require("electron");
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
const W = 420, H = 220;

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { offscreen: true } });
  await win.loadURL("data:text/html,<body></body>");
  const svg = "data:image/svg+xml;base64," + fs.readFileSync(path.join(root, "icon.svg")).toString("base64");
  const font = (f) => "data:font/woff2;base64," + fs.readFileSync(path.join(root, "fonts", f)).toString("base64");
  const px = await win.webContents.executeJavaScript(`(async () => {
    for (const [w, f] of [["600", ${JSON.stringify(font("barlow-600.woff2"))}], ["400", ${JSON.stringify(font("barlow-400.woff2"))}]]) {
      const ff = new FontFace("Barlow", "url(" + f + ")", { weight: w }); await ff.load(); document.fonts.add(ff);
    }
    const img = new Image(); img.src = ${JSON.stringify(svg)}; await img.decode();
    const c = document.createElement("canvas"); c.width = ${W}; c.height = ${H};
    const g = c.getContext("2d");
    g.fillStyle = "#16181d"; g.fillRect(0, 0, ${W}, ${H});
    g.imageSmoothingQuality = "high"; g.drawImage(img, (${W} - 88) / 2, 34, 88, 88);
    g.textAlign = "center"; g.fillStyle = "#f2f3f5"; g.font = "600 26px Barlow"; g.fillText("Melvor Compass", ${W} / 2, 158);
    g.fillStyle = "#9aa0aa"; g.font = "400 15px Barlow"; g.fillText("Starting…", ${W} / 2, 186);
    return Array.from(g.getImageData(0, 0, ${W}, ${H}).data);
  })()`);
  // 24-bit BMP: rows bottom-up, BGR, each row padded to 4 bytes
  const row = Math.ceil((W * 3) / 4) * 4, size = 54 + row * H, b = Buffer.alloc(size);
  b.write("BM", 0); b.writeUInt32LE(size, 2); b.writeUInt32LE(54, 10);
  b.writeUInt32LE(40, 14); b.writeInt32LE(W, 18); b.writeInt32LE(H, 22); b.writeUInt16LE(1, 26); b.writeUInt16LE(24, 28); b.writeUInt32LE(row * H, 34);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4, o = 54 + (H - 1 - y) * row + x * 3;
    b[o] = px[i + 2]; b[o + 1] = px[i + 1]; b[o + 2] = px[i];
  }
  fs.mkdirSync(path.join(root, "build"), { recursive: true });
  fs.writeFileSync(path.join(root, "build", "splash.bmp"), b);
  console.log("wrote build/splash.bmp (" + W + " × " + H + ")");
  app.exit(0);
});
