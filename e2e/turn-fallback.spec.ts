import { expect, test } from '@playwright/test';
import { killMockRelay, startMockRelay } from './mock-relay';
import { shot } from './helpers';

// TURN configuré mais injoignable (turn:127.0.0.1:9) : quand le gathering ICE se termine
// sans aucun candidat relay, l'UI affiche un message clair (statut + log diag).
// Captures destinées à la PR : elles montrent la différence avec le comportement STUN seul.
test('TURN injoignable : message clair affiché côté viewer et caméra', async ({ browser }) => {
  const relay = await startMockRelay();
  const relayParam = encodeURIComponent(relay.url);
  // transport=tcp : connexion refusée immédiatement -> gathering termine vite, sans candidat relay.
  const turnParam = `turn=${encodeURIComponent('turn:127.0.0.1:9?transport=tcp')}`;

  const camCtx = await browser.newContext();
  const viewCtx = await browser.newContext();
  const cam = await camCtx.newPage();
  const view = await viewCtx.newPage();

  await cam.goto(`camera.html?debug=1&relay=${relayParam}&${turnParam}`);
  await cam.click('#start-btn');
  await cam.waitForFunction(() => {
    const video = document.querySelector<HTMLVideoElement>('#preview');
    return !!video && !!video.srcObject && video.readyState >= 2;
  });
  await cam.click('#pair-btn');
  await expect(cam.locator('#room-code')).not.toBeHidden();
  const room = (await cam.locator('#room-code').textContent())!.trim();
  expect(room).toHaveLength(6);

  await view.goto(`viewer.html?debug=1&relay=${relayParam}&${turnParam}`);
  await view.fill('#room-input', room);
  await view.click('#join-room-btn');
  await view.locator('#camera-list button').first().click();

  // Viewer : le log diag (persistant) enregistre l'échec TURN ; le statut peut être
  // recouvert par « Connecté » si la connexion aboutit malgré tout en host.
  await expect(view.locator('#diag-log')).toContainText('TURN', { timeout: 30_000 });
  await view.locator('#diag summary').click();
  await shot(view, 'I3.7-viewer-turn-failed');

  // Caméra : le statut affiche le message clair d'échec TURN.
  await expect(cam.locator('#status')).toContainText('TURN', { timeout: 30_000 });
  await cam.locator('#diag summary').click();
  await expect(cam.locator('#diag-log')).toContainText('TURN');
  await shot(cam, 'I3.8-camera-turn-failed');

  await camCtx.close();
  await viewCtx.close();
  await killMockRelay(relay);
});
