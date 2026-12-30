// Renders the listing icon and images into /tmp/claude-quota-art.
// 1. Serve this folder: python3 -m http.server 48125 --bind 127.0.0.1
// 2. playwright-cli open about:blank, then playwright-cli run-code --filename=artwork/render.js
async page => {
  const browser = page.context().browser();
  const one = async (n, lang, file) => {
    const icon = n === "icon";
    const context = await browser.newContext({ viewport: icon ? { width: 512, height: 512 } : { width: 1920, height: 1080 }, deviceScaleFactor: icon ? 1 : 2 });
    const p = await context.newPage();
    await p.goto(`http://127.0.0.1:48125/art.html?n=${n}&lang=${lang}`);
    await p.evaluate(() => document.fonts.ready);
    await p.waitForLoadState("networkidle");
    await p.screenshot({ path: `/tmp/claude-quota-art/${file}.png`, omitBackground: icon });
    await context.close();
  };
  await one("icon", "en", "icon");
  for (const lang of ["en", "zh-CN"]) await Promise.all([1, 2, 3, 4, 5].map((n) => one(n, lang, `${lang}-${n}`)));
  return "rendered";
}
