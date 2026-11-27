import type { AlertKind } from './webrtc';

export interface AlertClip {
  kind: AlertKind;
  ts: number;
  blob: Blob;
  mimeType: string;
  durationMs: number;
}

// Sous-ensemble de MediaRecorder, injectable pour les tests (env node).
export interface RecorderLike {
  readonly state: string;
  start(timeslice?: number): void;
  stop(): void;
  ondataavailable: ((ev: { data: Blob }) => void) | null;
  onstop: (() => void) | null;
  onerror: ((ev: unknown) => void) | null;
}

export type RecorderFactory = (stream: MediaStream, mimeType: string) => RecorderLike;

const MIME_CANDIDATES = [
  'video/webm;codecs=vp9,opus',
  'video/webm;codecs=vp8,opus',
  'video/webm',
  'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
  'video/mp4',
];

export function pickRecorderMimeType(isSupported: (mime: string) => boolean): string | null {
  for (const mime of MIME_CANDIDATES) {
    try {
      if (isSupported(mime)) return mime;
    } catch {
      // on essaie le candidat suivant
    }
  }
  return null;
}

export function mimeExtension(mimeType: string): string {
  return mimeType.includes('mp4') ? 'mp4' : 'webm';
}

export function clipFileName(kind: AlertKind, ts: number, mimeType: string): string {
  const d = new Date(ts);
  const pad = (n: number): string => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return `babycam-${kind}-${stamp}.${mimeExtension(mimeType)}`;
}

interface Chunk {
  blob: Blob;
  ts: number;
}

interface PendingClip {
  kind: AlertKind;
  ts: number;
  pre: Chunk[];
  mark: number;
  stopAt: number;
  timer: ReturnType<typeof setTimeout>;
  resolve: (clip: AlertClip | null) => void;
  promise: Promise<AlertClip | null>;
}

// Limite mémoire : on ne conserve que les `max` derniers extraits en mémoire.
// add() retourne l'extrait évincé (ou null) pour que l'appelant libère ses ressources.
export class ClipStore {
  private clips: AlertClip[] = [];

  constructor(readonly max = 5) {}

  add(clip: AlertClip): AlertClip | null {
    this.clips.push(clip);
    return this.clips.length > this.max ? (this.clips.shift() ?? null) : null;
  }

  get list(): readonly AlertClip[] {
    return this.clips;
  }

  clear(): void {
    this.clips = [];
  }
}

export interface AlertClipRecorderOptions {
  preSeconds?: number;
  postSeconds?: number;
  timesliceMs?: number;
  now?: () => number;
  isTypeSupported?: (mime: string) => boolean;
  createRecorder?: RecorderFactory;
}

// Enregistre en continu le stream (ring buffer de ~preSeconds) et, sur alerte,
// produit un extrait de ~preSeconds avant + ~postSeconds après l'alerte.
export class AlertClipRecorder {
  private stream: MediaStream | null = null;
  private recorder: RecorderLike | null = null;
  private mimeType: string | null = null;
  private chunks: Chunk[] = [];
  private pending: PendingClip | null = null;
  private gen = 0;
  private readonly preMs: number;
  private readonly postMs: number;
  private readonly timesliceMs: number;
  private readonly now: () => number;
  private readonly isTypeSupported: (mime: string) => boolean;
  private readonly createRecorder: RecorderFactory;

  constructor(opts: AlertClipRecorderOptions = {}) {
    this.preMs = (opts.preSeconds ?? 10) * 1000;
    this.postMs = (opts.postSeconds ?? 10) * 1000;
    this.timesliceMs = opts.timesliceMs ?? 500;
    this.now = opts.now ?? (() => Date.now());
    this.isTypeSupported =
      opts.isTypeSupported ?? ((m) => typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(m));
    this.createRecorder =
      opts.createRecorder ?? ((s, mime) => new MediaRecorder(s, { mimeType: mime }) as unknown as RecorderLike);
  }

  get recording(): boolean {
    return this.recorder?.state === 'recording';
  }

  get activeMimeType(): string | null {
    return this.mimeType;
  }

  attach(stream: MediaStream | null): void {
    if (stream && this.stream === stream && this.recording) return;
    this.cancelPending();
    this.stopRecorder();
    this.chunks = [];
    this.stream = stream;
    this.mimeType = stream ? pickRecorderMimeType(this.isTypeSupported) : null;
    if (stream && this.mimeType) this.startRecorder();
  }

  detach(): void {
    this.cancelPending();
    this.stopRecorder();
    this.stream = null;
    this.mimeType = null;
    this.chunks = [];
  }

  // Résout avec l'extrait (avant + après) ou null si rien n'a pu être enregistré.
  recordAlert(kind: AlertKind, ts: number): Promise<AlertClip | null> {
    if (!this.stream) return Promise.resolve(null);
    if (!this.recording) {
      this.startRecorder();
      if (!this.recording) return Promise.resolve(null);
    }
    const now = this.now();
    if (this.pending) {
      // alerte pendant la fenêtre post : on étend la capture
      this.pending.stopAt = Math.max(this.pending.stopAt, now + this.postMs);
      clearTimeout(this.pending.timer);
      this.pending.timer = setTimeout(() => this.finalize(), this.pending.stopAt - now);
      return this.pending.promise;
    }
    let resolveFn!: (clip: AlertClip | null) => void;
    const promise = new Promise<AlertClip | null>((res) => {
      resolveFn = res;
    });
    this.pending = {
      kind,
      ts,
      pre: this.chunks.slice(),
      mark: this.chunks.length,
      stopAt: now + this.postMs,
      timer: setTimeout(() => this.finalize(), this.postMs),
      resolve: resolveFn,
      promise,
    };
    return promise;
  }

  private startRecorder(): void {
    if (!this.stream || !this.mimeType) return;
    let rec: RecorderLike;
    try {
      rec = this.createRecorder(this.stream, this.mimeType);
    } catch {
      return;
    }
    const gen = ++this.gen;
    rec.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) {
        this.chunks.push({ blob: ev.data, ts: this.now() });
        this.trim();
      }
    };
    rec.onstop = () => this.onRecorderStop(gen);
    rec.onerror = () => this.onRecorderStop(gen);
    try {
      rec.start(this.timesliceMs);
    } catch {
      this.gen++;
      return;
    }
    this.recorder = rec;
  }

  private stopRecorder(): void {
    this.gen++;
    const rec = this.recorder;
    this.recorder = null;
    if (rec && rec.state !== 'inactive') {
      try {
        rec.stop();
      } catch {
        // onstop peut ne jamais arriver : le gen invalide de toute façon
      }
    }
  }

  private finalize(): void {
    const rec = this.recorder;
    if (rec && rec.state === 'recording') {
      try {
        rec.stop();
        return; // onRecorderStop finalise via onstop
      } catch {
        // on finalise directement ci-dessous
      }
    }
    this.onRecorderStop(this.gen);
  }

  private onRecorderStop(gen: number): void {
    if (gen !== this.gen) return;
    this.recorder = null;
    const pending = this.pending;
    if (!pending) return;
    this.pending = null;
    clearTimeout(pending.timer);
    const all = pending.pre.concat(this.chunks.slice(pending.mark));
    // on garde les chunks récents comme nouveau buffer de pré-roll
    const now = this.now();
    this.chunks = this.chunks.filter((c) => now - c.ts <= this.preMs);
    const mime = this.mimeType ?? 'video/webm';
    if (all.length === 0) {
      pending.resolve(null);
    } else {
      const blob = new Blob(all.map((c) => c.blob), { type: mime });
      pending.resolve({
        kind: pending.kind,
        ts: pending.ts,
        blob,
        mimeType: mime,
        durationMs: all[all.length - 1].ts - all[0].ts + this.timesliceMs,
      });
    }
    // l'enregistrement continu reprend pour la prochaine alerte
    if (this.stream) this.startRecorder();
  }

  private cancelPending(): void {
    if (!this.pending) return;
    clearTimeout(this.pending.timer);
    this.pending.resolve(null);
    this.pending = null;
  }

  private trim(): void {
    if (this.pending) return; // conserve les chunks du clip en cours
    const now = this.now();
    while (this.chunks.length && now - this.chunks[0].ts > this.preMs) this.chunks.shift();
  }
}
