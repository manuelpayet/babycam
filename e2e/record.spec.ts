import { expect, test } from '@playwright/test';
import { createRoom, startCamera } from './pairing-helper';
import { relayParams, shot } from './helpers';
import { killMockRelay, startMockRelay } from './mock-relay';

test('extrait vidéo enregistré sur alerte et proposé au téléchargement côté viewer', async ({ browser }) => {
  const relay = await startMockRelay();
  const camCtx = await browser.newContext();
  const viewCtx = await browser.newContext({ acceptDownloads: true });
  const cam = await camCtx.newPage();
  const view = await viewCtx.newPage();

  await startCamera(cam, relay.url);
  const room = await createRoom(cam);

  // clipPre/clipPost raccourcis pour ne pas attendre 20 s en test.
  await view.goto('viewer.html' + relayParams(relay.url) + '&clipPre=1&clipPost=2');
  // seuils au minimum de sensibilité (via evaluate : la section détection est masquée
  // tant que le viewer n'est pas connecté) : seules les alertes manuelles comptent
  await view.evaluate(() => {
    const set = (id: string, v: string): void => {
      const el = document.querySelector<HTMLInputElement>(id);
      if (el) {
        el.value = v;
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
    };
    set('#noise-threshold', '100');
    set('#motion-sens', '1');
  });
  await view.fill('#room-input', room);
  await view.click('#join-room-btn');
  await view.waitForFunction(
    () => {
      const video = document.querySelector<HTMLVideoElement>('#remote');
      return !!video && !!video.srcObject && video.readyState >= 2;
    },
    null,
    { timeout: 30_000 },
  );
  // le recorder tourne en continu sur le remoteStream
  await view.waitForFunction(
    () =>
      (window as unknown as { __babycam?: { getClipRecorderState?: () => string } }).__babycam?.getClipRecorderState?.() ===
      'recording',
    null,
    { timeout: 15_000 },
  );

  await cam.evaluate(() => {
    const bc = (window as unknown as { __babycam?: { sendToAll?: (m: unknown) => void } }).__babycam;
    bc?.sendToAll?.({ type: 'alert', kind: 'noise', level: -18, ts: Date.now() });
  });

  const link = view.locator('#alert-history a[download]');
  await expect(link).toHaveCount(1, { timeout: 20_000 });
  await expect(link).toContainText(/télécharger|download/i);
  expect(await link.getAttribute('href')).toMatch(/^blob:/);
  expect(await link.getAttribute('download')).toMatch(/^babycam-noise-\d{8}-\d{6}\.webm$/);

  const clips = await view.evaluate(
    () => (window as unknown as { __babycam?: { getClips?: () => Array<{ size: number; mimeType: string }> } }).__babycam?.getClips?.() ?? [],
  );
  expect(clips).toHaveLength(1);
  expect(clips[0].size).toBeGreaterThan(0);
  expect(clips[0].mimeType).toContain('video/');

  await shot(view, 'I7.1-viewer-clip');

  const downloadPromise = view.waitForEvent('download');
  await link.click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/^babycam-noise-.*\.webm$/);

  // Limite mémoire : 6 alertes au total -> 6 entrées d'historique mais 5 liens max,
  // le plus ancien extrait est évincé (lien supprimé + URL blob révoquée).
  const sendAlert = async (): Promise<number> =>
    cam.evaluate(() => {
      const bc = (window as unknown as { __babycam?: { sendToAll?: (m: unknown) => void } }).__babycam;
      const ts = Date.now();
      bc?.sendToAll?.({ type: 'alert', kind: 'noise', level: -18, ts });
      return ts;
    });
  for (let n = 2; n <= 6; n++) {
    const ts = await sendAlert();
    // attend la finalisation de l'extrait (sinon l'alerte suivante étendrait la fenêtre)
    await view.waitForFunction(
      (t) => {
        const clips =
          (window as unknown as { __babycam?: { getClips?: () => Array<{ ts: number }> } }).__babycam?.getClips?.() ?? [];
        return clips.some((c) => c.ts === t);
      },
      ts,
      { timeout: 15_000 },
    );
    await expect(link).toHaveCount(Math.min(n, 5), { timeout: 15_000 });
  }
  await expect(view.locator('#alert-history li')).toHaveCount(6);
  await expect(link).toHaveCount(5);
  await expect(view.locator('#alert-history li').last().locator('a[download]')).toHaveCount(0);

  await camCtx.close();
  await viewCtx.close();
  await killMockRelay(relay);
});
