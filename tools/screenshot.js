// Takes the README screenshot (docs/screenshot.png) from the running app, in dark theme, with the character's
// name swapped for a neutral one (the README is public).
// Run with Electron while the app runs:  node_modules\electron\dist\electron.exe tools\screenshot.js [port] [page]
const { app, BrowserWindow, nativeTheme } = require("electron");
const fs = require("fs");
const path = require("path");

const port = Number(process.argv.find((a) => /^[0-9]{4,5}$/.test(a)) || 8765);
const page = process.argv.find((a) => a.startsWith("#/")) || "#/plan";
const out = path.join(__dirname, "..", "docs", "screenshot.png");

app.whenReady().then(async () => {
  nativeTheme.themeSource = "dark";
  const win = new BrowserWindow({ show: false, width: 1280, height: 800, useContentSize: true, webPreferences: { offscreen: true } });
  win.webContents.setZoomFactor(1);
  await win.loadURL(`http://127.0.0.1:${port}/${page}`);
  const ok = await win.webContents.executeJavaScript(`new Promise((done) => {
    let n = 0;
    const t = setInterval(() => {
      if (typeof S !== "undefined" && S?.master?.status === "ok") {
        clearInterval(t);
        store.set("plannerVersion", S.app.version);               // no "updated to" card
        tick = async () => {};                                     // hold still while the picture is taken
        CFG.look.theme = "dark"; applyLook(); render(); scrollTo(0, 0);
        const names = (S.saves?.list || []).map((x) => x.name).filter((x) => x && x.length > 1);
        const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        for (let x; (x = walk.nextNode());) for (const nm of names) if (x.nodeValue.includes(nm)) x.nodeValue = x.nodeValue.split(nm).join("Your character");
        setTimeout(() => done(true), 800);
      } else if (++n > 240) { clearInterval(t); done(false); }
    }, 250);
  })`);
  if (!ok) { console.error("the plan isn't ready on port " + port); app.exit(1); return; }
  const img = await win.webContents.capturePage();
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, img.toPNG());
  console.log("wrote docs/screenshot.png (" + img.getSize().width + " × " + img.getSize().height + ")");
  app.exit(0);
});
