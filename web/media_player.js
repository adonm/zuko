// Low-latency browser media players for Zuko remote desktop:
// 1) WebCodecs GPU H.264 Annex-B video decoder (zero-copy VideoFrame -> canvas)
// 2) WebCodecs Opus audio decoder -> AudioWorklet stereo ring buffer (~30ms playout)
// 3) Optional native WebRTC SRTP media receiver (signaled over blood-p2p)

import { VIDEO_FLAG_KEYFRAME, VIDEO_FLAG_MORE } from './p2p_client.js';

export function findAnnexBNals(bytes) {
  const nals = [];
  const len = bytes.byteLength;
  let i = 0;
  let curStart = -1;
  while (i + 2 < len) {
    let scLen = 0;
    if (bytes[i] === 0 && bytes[i + 1] === 0) {
      if (bytes[i + 2] === 1) scLen = 3;
      else if (i + 3 < len && bytes[i + 2] === 0 && bytes[i + 3] === 1) scLen = 4;
    }
    if (scLen > 0) {
      if (curStart >= 0 && i > curStart) {
        nals.push({ type: bytes[curStart] & 0x1f, start: curStart, end: i });
      }
      curStart = i + scLen;
      i += scLen;
    } else {
      i++;
    }
  }
  if (curStart >= 0 && curStart < len) {
    nals.push({ type: bytes[curStart] & 0x1f, start: curStart, end: len });
  }
  return nals;
}

const hex2 = (b) => b.toString(16).padStart(2, '0');

export function parseAnnexBMetadata(bytes) {
  const nals = findAnnexBNals(bytes);
  let hasSps = false;
  let hasPps = false;
  let hasIdr = false;
  let codec = null;
  for (const n of nals) {
    if (n.type === 7) {
      hasSps = true;
      if (n.end - n.start >= 4) {
        codec = `avc1.${hex2(bytes[n.start + 1])}${hex2(bytes[n.start + 2])}${hex2(bytes[n.start + 3])}`;
      }
    } else if (n.type === 8) {
      hasPps = true;
    } else if (n.type === 5) {
      hasIdr = true;
    }
  }
  return { hasSps, hasPps, hasIdr, codec };
}

export class VideoChunkAssembler {
  constructor() {
    this.activeSeq = -1;
    this.keyframe = false;
    this.ptsMs = 0;
    this.parts = [];
    this.totalBytes = 0;
  }

  reset() {
    this.activeSeq = -1;
    this.parts = [];
    this.totalBytes = 0;
  }

  pushPacket(pkt) {
    if (!pkt || pkt.byteLength < 9) return null;
    const dv = new DataView(pkt.buffer, pkt.byteOffset, pkt.byteLength);
    const flags = pkt[1];
    const seq = dv.getUint16(2);
    const ptsMs = dv.getUint32(4);
    const isKey = (flags & VIDEO_FLAG_KEYFRAME) !== 0;
    const more = (flags & VIDEO_FLAG_MORE) !== 0;
    const body = pkt.subarray(8);

    if (!more && this.activeSeq !== seq) {
      this.reset();
      return { seq, ptsMs, keyframe: isKey, data: body };
    }
    if (this.activeSeq !== seq) {
      this.activeSeq = seq;
      this.keyframe = isKey;
      this.ptsMs = ptsMs;
      this.parts = [body];
      this.totalBytes = body.byteLength;
    } else {
      this.parts.push(body);
      this.totalBytes += body.byteLength;
    }
    if (more) return null;

    const merged = new Uint8Array(this.totalBytes);
    let off = 0;
    for (const p of this.parts) {
      merged.set(p, off);
      off += p.byteLength;
    }
    const out = { seq: this.activeSeq, ptsMs: this.ptsMs, keyframe: this.keyframe, data: merged };
    this.reset();
    return out;
  }
}

export function supportsWebCodecsH264() {
  return typeof VideoDecoder === 'function' && typeof EncodedVideoChunk === 'function';
}

export async function probeWebCodecsH264() {
  if (!supportsWebCodecsH264()) return false;
  try {
    const r = await VideoDecoder.isConfigSupported({
      codec: 'avc1.42e01f', optimizeForLatency: true, hardwareAcceleration: 'no-preference',
    });
    return Boolean(r && r.supported);
  } catch {
    return false;
  }
}

export function supportsWebCodecsOpus() {
  return typeof AudioDecoder === 'function' && typeof EncodedAudioChunk === 'function'
    && typeof AudioContext !== 'undefined';
}

export class H264VideoPlayer {
  constructor({ onFrame, onNeedKeyframe, onError, onStats } = {}) {
    this.onFrame = onFrame || (() => {});
    this.onNeedKeyframe = onNeedKeyframe || (() => {});
    this.onError = onError || (() => {});
    this.onStats = onStats || (() => {});
    this.assembler = new VideoChunkAssembler();
    this.decoder = null;
    this.codec = '';
    this.waitingForKey = true;
    this.lastFrame = null;
    this.lastKfReqMs = 0;
    this.statFrames = 0;
    this.statBytes = 0;
    this.statWindowMs = performance.now();
    this.closed = false;
  }

  _requestKeyframe() {
    const now = performance.now();
    if (now - this.lastKfReqMs < 600) return;
    this.lastKfReqMs = now;
    this.onNeedKeyframe();
  }

  _ensureDecoder(codec) {
    if (this.decoder && this.decoder.state === 'configured' && this.codec === codec) return true;
    this._closeDecoder();
    if (!supportsWebCodecsH264()) return false;
    try {
      this.decoder = new VideoDecoder({
        output: (frame) => {
          if (this.closed) { frame.close(); return; }
          if (this.lastFrame) {
            try { this.lastFrame.close(); } catch {}
          }
          this.lastFrame = frame;
          this.statFrames++;
          this.onFrame(frame);
        },
        error: (err) => {
          this.waitingForKey = true;
          this._closeDecoder();
          this._requestKeyframe();
          this.onError(err);
        },
      });
      this.decoder.configure({
        codec: codec || 'avc1.42e01f',
        optimizeForLatency: true,
        hardwareAcceleration: 'no-preference',
      });
      this.codec = codec || 'avc1.42e01f';
      return true;
    } catch (err) {
      this._closeDecoder();
      this.onError(err);
      return false;
    }
  }

  _closeDecoder() {
    if (this.decoder) {
      try { if (this.decoder.state !== 'closed') this.decoder.close(); } catch {}
      this.decoder = null;
    }
    this.codec = '';
  }

  pushPacket(pkt) {
    if (this.closed) return;
    const au = this.assembler.pushPacket(pkt);
    if (!au || !au.data.byteLength) return;

    this.statBytes += au.data.byteLength;
    const now = performance.now();
    if (now - this.statWindowMs >= 1000) {
      const dt = (now - this.statWindowMs) / 1000;
      this.onStats({
        fps: Math.round(this.statFrames / dt),
        kbps: Math.round((this.statBytes * 8) / (dt * 1000)),
      });
      this.statFrames = 0;
      this.statBytes = 0;
      this.statWindowMs = now;
    }

    const meta = parseAnnexBMetadata(au.data);
    const isKey = au.keyframe || meta.hasIdr;
    if (isKey && meta.codec && meta.codec !== this.codec) {
      if (!this._ensureDecoder(meta.codec)) return;
      this.waitingForKey = false;
    } else if (!this.decoder) {
      if (!isKey) { this._requestKeyframe(); return; }
      if (!this._ensureDecoder(meta.codec || 'avc1.42e01f')) return;
      this.waitingForKey = false;
    }

    if (this.waitingForKey && !isKey) {
      this._requestKeyframe();
      return;
    }
    if (this.decoder.decodeQueueSize > 2 && !isKey) {
      this.waitingForKey = true;
      this._requestKeyframe();
      return;
    }
    if (isKey) this.waitingForKey = false;

    try {
      this.decoder.decode(new EncodedVideoChunk({
        type: isKey ? 'key' : 'delta',
        timestamp: au.ptsMs * 1000,
        data: au.data,
      }));
    } catch {
      this.waitingForKey = true;
      this._requestKeyframe();
    }
  }

  reset(clearFrame = false) {
    this.assembler.reset();
    this.waitingForKey = true;
    this._closeDecoder();
    this.statFrames = 0;
    this.statBytes = 0;
    this.statWindowMs = performance.now();
    if (clearFrame && this.lastFrame) {
      try { this.lastFrame.close(); } catch {}
      this.lastFrame = null;
    }
  }

  close() {
    this.closed = true;
    this.reset();
    if (this.lastFrame) {
      try { this.lastFrame.close(); } catch {}
      this.lastFrame = null;
    }
  }
}

const AUDIO_WORKLET_CODE = `
class ZukoPcmRing extends AudioWorkletProcessor {
  constructor() {
    super();
    this.cap = 16384;
    this.l = new Float32Array(this.cap);
    this.r = new Float32Array(this.cap);
    this.rd = 0;
    this.wr = 0;
    this.maxLead = 4800; // ~100ms @ 48kHz
    this.port.onmessage = (ev) => {
      const { l, r } = ev.data || {};
      if (!l) return;
      const n = l.length;
      const avail = (this.wr - this.rd + this.cap) % this.cap;
      if (avail + n > this.maxLead) {
        const drop = (avail + n) - 1920; // trim back to ~40ms
        this.rd = (this.rd + Math.max(0, drop)) % this.cap;
      }
      for (let i = 0; i < n; i++) {
        this.l[this.wr] = l[i];
        this.r[this.wr] = r ? r[i] : l[i];
        this.wr = (this.wr + 1) % this.cap;
      }
    };
  }
  process(_inputs, outputs) {
    const out = outputs[0];
    if (!out || !out.length) return true;
    const ch0 = out[0];
    const ch1 = out[1] || out[0];
    for (let i = 0; i < ch0.length; i++) {
      if (this.rd !== this.wr) {
        ch0[i] = this.l[this.rd];
        if (out[1]) ch1[i] = this.r[this.rd];
        this.rd = (this.rd + 1) % this.cap;
      } else {
        ch0[i] = 0;
        if (out[1]) ch1[i] = 0;
      }
    }
    return true;
  }
}
registerProcessor('zuko-pcm-ring', ZukoPcmRing);
`;

export class OpusAudioPlayer {
  constructor() {
    this.ctx = null;
    this.gain = null;
    this.node = null;
    this.workletUrl = null;
    this.decoder = null;
    this.muted = true;
    this.ready = false;
    this.starting = false;
    this.closed = false;
    this.nextPlayTime = 0;
  }

  async ensureStarted() {
    if (this.ready || this.starting || this.closed || !supportsWebCodecsOpus()) return;
    this.starting = true;
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new Ctx({ sampleRate: 48000, latencyHint: 'interactive' });
      this.gain = this.ctx.createGain();
      this.gain.gain.value = this.muted ? 0 : 1;
      this.gain.connect(this.ctx.destination);

      if (this.ctx.audioWorklet) {
        const blob = new Blob([AUDIO_WORKLET_CODE], { type: 'text/javascript' });
        this.workletUrl = URL.createObjectURL(blob);
        await this.ctx.audioWorklet.addModule(this.workletUrl);
        if (this.closed) return;
        this.node = new AudioWorkletNode(this.ctx, 'zuko-pcm-ring', { outputChannelCount: [2] });
        this.node.connect(this.gain);
      }

      this.decoder = new AudioDecoder({
        output: (ad) => this._handleAudioData(ad),
        error: () => {},
      });
      this.decoder.configure({ codec: 'opus', sampleRate: 48000, numberOfChannels: 2 });
      this.ready = true;
    } catch {
      this.close();
    } finally {
      this.starting = false;
    }
  }

  _handleAudioData(ad) {
    try {
      if (this.closed || !this.ctx) return;
      const frames = ad.numberOfFrames;
      const ch = ad.numberOfChannels || 1;
      const l = new Float32Array(frames);
      const r = new Float32Array(frames);
      if (ad.format === 'f32-planar') {
        ad.copyTo(l, { planeIndex: 0, format: 'f32-planar' });
        if (ch > 1) ad.copyTo(r, { planeIndex: 1, format: 'f32-planar' });
        else r.set(l);
      } else {
        const interleaved = new Float32Array(frames * ch);
        ad.copyTo(interleaved, { planeIndex: 0, format: 'f32' });
        for (let i = 0; i < frames; i++) {
          l[i] = interleaved[i * ch];
          r[i] = ch > 1 ? interleaved[i * ch + 1] : l[i];
        }
      }
      if (this.node) {
        this.node.port.postMessage({ l, r }, [l.buffer, r.buffer]);
      } else if (this.ctx && this.gain && !this.muted) {
        const buf = this.ctx.createBuffer(2, frames, ad.sampleRate || 48000);
        buf.copyToChannel(l, 0);
        buf.copyToChannel(r, 1);
        const src = this.ctx.createBufferSource();
        src.buffer = buf;
        src.connect(this.gain);
        const now = this.ctx.currentTime;
        if (this.nextPlayTime < now || this.nextPlayTime > now + 0.12) this.nextPlayTime = now + 0.02;
        src.start(this.nextPlayTime);
        this.nextPlayTime += buf.duration;
      }
    } catch {
    } finally {
      ad.close();
    }
  }

  setMuted(muted) {
    this.muted = Boolean(muted);
    if (this.gain && this.ctx) {
      this.gain.gain.setValueAtTime(this.muted ? 0 : 1, this.ctx.currentTime);
    }
    if (!this.muted) {
      this.ensureStarted().then(() => {
        if (this.ctx && this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
      });
    }
  }

  pushPacket(pkt) {
    if (this.closed || this.muted || !pkt || pkt.byteLength < 8) return;
    if (!this.ready) {
      this.ensureStarted();
      return;
    }
    if (!this.decoder || this.decoder.state !== 'configured') return;
    if (this.decoder.decodeQueueSize > 4) return;
    const dv = new DataView(pkt.buffer, pkt.byteOffset, pkt.byteLength);
    const ptsMs = dv.getUint32(3);
    const payload = pkt.subarray(7);
    try {
      this.decoder.decode(new EncodedAudioChunk({
        type: 'key',
        timestamp: ptsMs * 1000,
        data: payload,
      }));
    } catch {}
  }

  close() {
    this.closed = true;
    this.ready = false;
    if (this.decoder) {
      try { if (this.decoder.state !== 'closed') this.decoder.close(); } catch {}
      this.decoder = null;
    }
    if (this.node) {
      try { this.node.disconnect(); } catch {}
      this.node = null;
    }
    if (this.ctx) {
      try { this.ctx.close(); } catch {}
      this.ctx = null;
    }
    if (this.workletUrl) {
      try { URL.revokeObjectURL(this.workletUrl); } catch {}
      this.workletUrl = null;
    }
  }
}

export class WebRtcMediaReceiver {
  constructor({ iceServers, onSignalOut, onStream, onConnected, onFallback } = {}) {
    this.iceServers = iceServers || [{ urls: ['stun:stun.l.google.com:19302'] }];
    this.onSignalOut = onSignalOut || (() => {});
    this.onStream = onStream || (() => {});
    this.onConnected = onConnected || (() => {});
    this.onFallback = onFallback || (() => {});
    this.pc = null;
    this.connected = false;
    this.closed = false;
    this.watchdog = setTimeout(() => {
      if (!this.connected && !this.closed) this._triggerFallback();
    }, 6500);
  }

  _triggerFallback() {
    if (this.closed) return;
    this.close();
    this.onFallback();
  }

  _ensurePc() {
    if (this.pc) return this.pc;
    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    pc.onicecandidate = (ev) => {
      if (this.closed || !ev.candidate || !ev.candidate.candidate) return;
      this.onSignalOut({
        type: 'ice',
        sdpMLineIndex: ev.candidate.sdpMLineIndex ?? 0,
        candidate: ev.candidate.candidate,
      });
    };
    pc.ontrack = (ev) => {
      if (this.closed) return;
      try {
        if (ev.receiver && 'playoutDelayHint' in ev.receiver) ev.receiver.playoutDelayHint = 0;
        if (ev.receiver && 'jitterBufferTarget' in ev.receiver) ev.receiver.jitterBufferTarget = 0;
      } catch {}
      const stream = (ev.streams && ev.streams[0]) || new MediaStream([ev.track]);
      this.onStream(stream);
    };
    pc.oniceconnectionstatechange = () => {
      if (this.closed) return;
      const st = pc.iceConnectionState;
      if (st === 'connected' || st === 'completed') {
        this.connected = true;
        clearTimeout(this.watchdog);
        this.onConnected();
      } else if (st === 'failed') {
        this._triggerFallback();
      }
    };
    this.pc = pc;
    return pc;
  }

  async handleSignal(msg) {
    if (this.closed || !msg) return;
    const pc = this._ensurePc();
    if (msg.type === 'offer' && msg.sdp) {
      await pc.setRemoteDescription({ type: 'offer', sdp: msg.sdp });
      const ans = await pc.createAnswer();
      await pc.setLocalDescription(ans);
      this.onSignalOut({ type: 'answer', sdp: ans.sdp });
    } else if (msg.type === 'ice' && msg.candidate) {
      await pc.addIceCandidate({
        candidate: msg.candidate,
        sdpMLineIndex: msg.sdpMLineIndex ?? 0,
      }).catch(() => {});
    }
  }

  close() {
    this.closed = true;
    clearTimeout(this.watchdog);
    if (this.pc) {
      try { this.pc.close(); } catch {}
      this.pc = null;
    }
  }
}