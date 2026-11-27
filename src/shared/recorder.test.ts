import { describe, expect, it } from 'vitest';
import {
  AlertClipRecorder,
  ClipStore,
  clipFileName,
  mimeExtension,
  pickRecorderMimeType,
  type AlertClip,
  type RecorderLike,
} from './recorder';

class FakeRecorder implements RecorderLike {
  state = 'inactive';
  timeslice = 0;
  ondataavailable: ((ev: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  constructor(readonly stream: unknown, readonly mimeType: string) {}
  start(timeslice?: number): void {
    this.state = 'recording';
    this.timeslice = timeslice ?? 0;
  }
  stop(): void {
    this.state = 'inactive';
    queueMicrotask(() => this.onstop?.());
  }
  emit(size = 10): void {
    this.ondataavailable?.({ data: new Blob([new Uint8Array(size)]) });
  }
}

function makeRecorder(opts: { pre?: number; post?: number; supported?: string[] } = {}) {
  const created: FakeRecorder[] = [];
  const supported = opts.supported ?? ['video/webm;codecs=vp8,opus', 'video/webm'];
  const rec = new AlertClipRecorder({
    preSeconds: opts.pre ?? 10,
    postSeconds: opts.post ?? 10,
    timesliceMs: 100,
    isTypeSupported: (m) => supported.includes(m),
    createRecorder: (stream, mime) => {
      const f = new FakeRecorder(stream, mime);
      created.push(f);
      return f;
    },
  });
  const stream = { id: 'fake-stream' } as unknown as MediaStream;
  return { rec, created, stream };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('pickRecorderMimeType', () => {
  it('prend le premier candidat supporté', () => {
    expect(pickRecorderMimeType((m) => m === 'video/webm')).toBe('video/webm');
    expect(pickRecorderMimeType(() => true)).toBe('video/webm;codecs=vp9,opus');
  });

  it('retombe sur mp4 si webm est refusé', () => {
    expect(pickRecorderMimeType((m) => m.includes('mp4'))).toBe('video/mp4;codecs=avc1.42E01E,mp4a.40.2');
  });

  it('retourne null si rien n est supporté et ignore les isTypeSupported qui throw', () => {
    expect(pickRecorderMimeType(() => false)).toBeNull();
    expect(
      pickRecorderMimeType(() => {
        throw new Error('boom');
      }),
    ).toBeNull();
  });
});

describe('clipFileName / mimeExtension', () => {
  it('produit un nom de fichier horodaté', () => {
    const ts = new Date(2026, 10, 27, 9, 5, 3).getTime();
    expect(clipFileName('noise', ts, 'video/webm;codecs=vp8,opus')).toBe('babycam-noise-20261127-090503.webm');
    expect(clipFileName('motion', ts, 'video/mp4')).toBe('babycam-motion-20261127-090503.mp4');
    expect(mimeExtension('video/webm')).toBe('webm');
    expect(mimeExtension('video/mp4;codecs=avc1')).toBe('mp4');
  });
});

describe('AlertClipRecorder', () => {
  it('ne produit rien sans stream attaché', async () => {
    const { rec } = makeRecorder();
    expect(await rec.recordAlert('noise', Date.now())).toBeNull();
  });

  it('ne produit rien si aucun mime n est supporté', async () => {
    const { rec, stream } = makeRecorder({ supported: [] });
    rec.attach(stream);
    expect(rec.recording).toBe(false);
    expect(await rec.recordAlert('noise', Date.now())).toBeNull();
  });

  it('assemble un extrait des chunks avant + après l alerte', async () => {
    const { rec, created, stream } = makeRecorder({ pre: 10, post: 0.1 });
    rec.attach(stream);
    const r0 = created[0];
    expect(rec.recording).toBe(true);
    expect(r0.mimeType).toBe('video/webm;codecs=vp8,opus');
    expect(r0.timeslice).toBe(100);

    r0.emit(10); // chunk "avant"
    await sleep(20);
    r0.emit(10); // chunk "avant"
    const clipPromise = rec.recordAlert('noise', 1234);
    await sleep(20);
    r0.emit(10); // chunk "après"
    await sleep(20);
    r0.emit(10); // chunk "après"

    const clip = await clipPromise;
    expect(clip).not.toBeNull();
    expect(clip!.kind).toBe('noise');
    expect(clip!.ts).toBe(1234);
    expect(clip!.mimeType).toBe('video/webm;codecs=vp8,opus');
    expect(clip!.blob.type).toBe('video/webm;codecs=vp8,opus');
    expect(clip!.blob.size).toBe(40); // 4 chunks de 10 octets
    expect(clip!.durationMs).toBeGreaterThan(0);
    // l'enregistrement continu a repris après la finalisation
    expect(created.length).toBe(2);
    expect(rec.recording).toBe(true);
  });

  it('étend la fenêtre post si une alerte arrive pendant la capture', async () => {
    const { rec, created, stream } = makeRecorder({ pre: 10, post: 0.15 });
    rec.attach(stream);
    const r0 = created[0];
    const p1 = rec.recordAlert('motion', 100);
    await sleep(60);
    r0.emit(10); // post
    const p2 = rec.recordAlert('noise', 200); // étend la fenêtre
    expect(p2).toBe(p1);
    await sleep(120); // encore dans la fenêtre étendue
    r0.emit(10); // post, après la 2e alerte
    const clip = await p1;
    expect(clip).not.toBeNull();
    expect(clip!.blob.size).toBe(20); // 2 chunks post uniquement (pas de pré)
  });

  it('retombe sur un enregistrement post-seul si le recorder était arrêté', async () => {
    const { rec, created, stream } = makeRecorder({ pre: 10, post: 0.1 });
    rec.attach(stream);
    created[0].state = 'inactive'; // simule un recorder arrêté
    const p = rec.recordAlert('noise', 1);
    await sleep(10);
    created[created.length - 1].emit(10);
    const clip = await p;
    expect(clip).not.toBeNull();
    expect(clip!.blob.size).toBe(10);
  });

  it('limite le ring buffer à la fenêtre pre quand aucune alerte n est en cours', async () => {
    const { rec, created, stream } = makeRecorder({ pre: 0.1, post: 0.1 });
    rec.attach(stream);
    const r0 = created[0];
    r0.emit(10);
    await sleep(150); // hors fenêtre pre
    r0.emit(10);
    const p = rec.recordAlert('noise', 1);
    await sleep(10);
    r0.emit(10);
    const clip = await p;
    expect(clip).not.toBeNull();
    // seul le chunk récent (avant) + le chunk post sont conservés : l ancien est trimmé
    expect(clip!.blob.size).toBe(20);
  });

  it('résout null si aucun chunk n a été reçu', async () => {
    const { rec, stream } = makeRecorder({ post: 0.05 });
    rec.attach(stream);
    expect(await rec.recordAlert('noise', 1)).toBeNull();
  });

  it('detach annule un clip en cours et stoppe le recorder', async () => {
    const { rec, created, stream } = makeRecorder({ post: 5 });
    rec.attach(stream);
    const p = rec.recordAlert('noise', 1);
    rec.detach();
    expect(await p).toBeNull();
    expect(rec.recording).toBe(false);
    expect(created[0].state).toBe('inactive');
  });

  it('reattach sur un nouveau stream redémarre proprement', async () => {
    const { rec, created, stream } = makeRecorder({ post: 5 });
    rec.attach(stream);
    const other = { id: 'other' } as unknown as MediaStream;
    rec.attach(other);
    expect(created.length).toBe(2);
    expect(rec.recording).toBe(true);
    expect(created[0].state).toBe('inactive');
  });
});

describe('ClipStore', () => {
  const mk = (ts: number): AlertClip => ({
    kind: 'noise',
    ts,
    blob: new Blob([new Uint8Array([ts])]),
    mimeType: 'video/webm',
    durationMs: 1000,
  });

  it('garde les max derniers extraits et retourne l extrait évincé', () => {
    const store = new ClipStore(3);
    expect(store.add(mk(1))).toBeNull();
    expect(store.add(mk(2))).toBeNull();
    expect(store.add(mk(3))).toBeNull();
    expect(store.list.map((c) => c.ts)).toEqual([1, 2, 3]);

    const evicted = store.add(mk(4));
    expect(evicted?.ts).toBe(1);
    expect(store.list.map((c) => c.ts)).toEqual([2, 3, 4]);

    expect(store.add(mk(5))?.ts).toBe(2);
    expect(store.list.map((c) => c.ts)).toEqual([3, 4, 5]);
  });

  it('a un max de 5 par défaut', () => {
    const store = new ClipStore();
    for (let i = 1; i <= 7; i++) store.add(mk(i));
    expect(store.list).toHaveLength(5);
    expect(store.list[0].ts).toBe(3);
  });

  it('clear() vide le store', () => {
    const store = new ClipStore(2);
    store.add(mk(1));
    store.add(mk(2));
    store.clear();
    expect(store.list).toEqual([]);
    expect(store.add(mk(3))).toBeNull();
    expect(store.list.map((c) => c.ts)).toEqual([3]);
  });
});
