// v0.8.129 (Owner) — jedes neu gewählte Reparaturfoto (New/Edit Repair, `ImageUpload crop`) geht durch den Zuschnitt-Dialog.
// Läufe, die nicht den Zuschnitt selbst prüfen (das tut repair-photo-crop.e2e.mjs), wählen dort „Without cropping" (Original).
// Für jedes Foto erscheint der Dialog einmal nacheinander. Rückgabe: 'OK' mit der Anzahl, oder die Stelle, an der es hing.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function ohneZuschnitt(c, erwartet = 1, msJe = 15000) {
  for (let i = 0; i < erwartet; i++) {
    const ende = Date.now() + msJe;
    while (Date.now() < ende && !(await c.ev("return !!document.querySelector('[data-crop-dialog] [data-crop-original]');"))) await sleep(200);
    if (!(await c.ev("return !!document.querySelector('[data-crop-dialog] [data-crop-original]');"))) return `KEIN-ZUSCHNITT-DIALOG(${i + 1}/${erwartet})`;
    await c.ev("document.querySelector('[data-crop-dialog] [data-crop-original]').click(); return 1;");
    const weg = Date.now() + 10000;
    while (Date.now() < weg && (await c.ev("return !!document.querySelector('[data-crop-dialog]');"))) {
      // Das nächste Foto öffnet denselben Dialog sofort wieder — ein neuer Dialog ist kein Hängen.
      if (i + 1 < erwartet) break;
      await sleep(200);
    }
    await sleep(300);
  }
  return (await c.ev("return !document.querySelector('[data-crop-dialog]');")) ? 'OK' : 'ZUSCHNITT-OFFEN';
}
