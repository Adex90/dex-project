/**
 * The guards every screen is held to, measured in the browser: no sideways scroll, headings that step one level at a
 * time, fields of 16 px or more on a phone, filled controls that read (WCAG AA), square corners except on circles,
 * and no "1 hojas". Used by ruta-a.mjs (the client's and the public screens) and aml.mjs (the staff consoles).
 */
export function surface() {
  const out = [];
  const shown = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
  const name = (el) => `<${el.tagName.toLowerCase()} ${el.dataset.testid ?? ""} "${(el.textContent ?? "").trim().slice(0, 30)}">`;
  if (document.documentElement.scrollWidth > innerWidth) out.push(`scrolls sideways: ${document.documentElement.scrollWidth}`);
  let level = 0;
  for (const h of document.querySelectorAll("h1,h2,h3,h4,h5,h6")) {
    if (!shown(h) || h.closest("dialog:not([open])")) continue;
    const next = Number(h.tagName[1]);
    if (next > level + 1) out.push(`heading jumps h${level} to h${next}: ${name(h)}`);
    level = next;
  }
  const paint = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  const rgba = (color) => {
    paint.clearRect(0, 0, 1, 1);
    paint.fillStyle = color;
    paint.fillRect(0, 0, 1, 1);
    return [...paint.getImageData(0, 0, 1, 1).data];
  };
  const luminance = ([r, g, b]) => {
    const [x, y, z] = [r, g, b].map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
    return 0.2126 * x + 0.7152 * y + 0.0722 * z;
  };
  for (const el of document.querySelectorAll("button, a, [role=button]")) {
    if (!shown(el) || el.disabled || !el.innerText.trim()) continue;
    const style = getComputedStyle(el);
    const back = rgba(style.backgroundColor);
    if (back[3] < 255) continue;
    const [hi, lo] = [luminance(rgba(style.color)), luminance(back)].sort((a, b) => b - a);
    const ratio = (hi + 0.05) / (lo + 0.05);
    const large = parseFloat(style.fontSize) >= 24 || (parseFloat(style.fontSize) >= 18.66 && Number(style.fontWeight) >= 700);
    if (ratio < (large ? 3 : 4.5)) out.push(`contrast ${ratio.toFixed(2)} on ${name(el)}`);
  }
  for (const el of document.querySelectorAll("body *")) {
    if (!shown(el) || el.tagName === "INPUT" || getComputedStyle(el).borderTopLeftRadius === "0px") continue;
    const box = el.getBoundingClientRect();
    if (Math.abs(box.width - box.height) > 1) out.push(`rounded ${name(el)}`);
  }
  if (innerWidth < 640) {
    for (const field of document.querySelectorAll("input, select, textarea")) {
      if (!shown(field) || ["checkbox", "radio", "range", "file", "hidden"].includes(field.type)) continue;
      const size = parseFloat(getComputedStyle(field).fontSize);
      if (size < 16) out.push(`field ${field.id} at ${size}px zooms on iOS`);
    }
  }
  const singular = document.body.innerText.match(
    /(^|[^\d.,])1 (hojas|cuentas|lingotes|posiciones|alertas|intentos|páginas|expedientes|vigentes|recientes|abiertas|pagados|notificaciones|usos)\b/i,
  );
  if (singular) out.push(`plural after one: "${singular[0].trim()}"`);
  return out;
}

/** Runs `surface` on each path at phone and tablet widths, and puts the page's own size back. */
export async function sweep(page, base, paths) {
  const size = page.viewportSize();
  const found = [];
  for (const width of [390, 768]) {
    await page.setViewportSize({ width, height: 900 });
    for (const path of paths) {
      await page.goto(`${base}${path}`);
      await page.waitForLoadState("networkidle");
      // Placeholders leave, and a page's entrance settles.
      await page.waitForTimeout(400);
      found.push(...(await page.evaluate(surface)).map((what) => `${width} ${path}: ${what}`));
    }
  }
  await page.setViewportSize(size);
  return found;
}

