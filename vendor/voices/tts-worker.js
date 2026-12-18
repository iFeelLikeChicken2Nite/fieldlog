// Fieldlog voices: Kokoro and Piper, run off the main thread so the map stays smooth.
// Everything they need is downloaded once into the 'roadlore-voices' cache (Kokoro's model goes into
// transformers.js's own cache), so after the download they work with no signal.
const CACHE = 'roadlore-voices';
const JSD = 'https://cdn.jsdelivr.net/npm/';
const TJS = JSD + '@huggingface/transformers@3.5.1/dist/ort-wasm-simd-threaded.jsep.';
const ORTW = JSD + 'onnxruntime-web@1.31.1/dist/ort-wasm-simd-threaded.wasm';
const PHON = JSD + '@diffusionstudio/piper-wasm@1.0.0/build/piper_phonemize.';
const PIPER_HF = 'https://huggingface.co/rhasspy/piper-voices/resolve/main/';
const KOKORO_ID = 'onnx-community/Kokoro-82M-v1.0-ONNX';
// rough sizes, for a steady progress bar (servers don't always say how big a file is)
const SIZE = {[TJS + 'mjs']:45e3, [TJS + 'wasm']:21.6e6, [ORTW]:14.8e6, [PHON + 'wasm']:0.64e6, [PHON + 'data']:18.1e6};

export const piperPath = id => { const [loc, name, q] = id.split('-'); return `${loc.split('_')[0]}/${loc}/${name}/${q}/${id}.onnx`; };

async function getFile(url, onBytes){
  let c = null;
  try { c = await caches.open(CACHE); const hit = await c.match(url); if (hit) { const b = await hit.arrayBuffer(); onBytes && onBytes(b.byteLength, b.byteLength); return b; } } catch (e) {}
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url.split('/').pop()}`);
  const total = Math.max(+res.headers.get('Content-Length') || 0, SIZE[url] || 0);
  const parts = []; let got = 0;
  if (res.body && res.body.getReader) {
    const r = res.body.getReader();
    for (;;) { const {done, value} = await r.read(); if (done) break; parts.push(value); got += value.length; onBytes && onBytes(got, Math.max(total, got)); }
  } else { parts.push(new Uint8Array(await res.arrayBuffer())); }
  const buf = await new Blob(parts).arrayBuffer();
  onBytes && onBytes(buf.byteLength, buf.byteLength);
  if (c) try { await c.put(url, new Response(buf.slice(0), {headers:{'Content-Type': res.headers.get('Content-Type') || 'application/octet-stream'}})); } catch (e) {}
  return buf;
}

// progress across several files at once
function tracker(id){
  const files = {};
  let last = 0;
  return (name, loaded, total) => {
    files[name] = [loaded, total || loaded];
    let l = 0, t = 0; for (const k in files) { l += files[k][0]; t += files[k][1]; }
    const now = Date.now();
    if (now - last > 200 || l >= t) { last = now; self.postMessage({type:'progress', id, loaded:l, total:t}); }
  };
}

/* ---------- Kokoro ---------- */
let kokoro = null, kokoroLoading = null;
async function loadKokoro(id){
  if (kokoro) return kokoro;
  if (kokoroLoading) return kokoroLoading;
  kokoroLoading = (async () => {
    const prog = tracker(id);
    // expected sizes up front so the bar doesn't jump back when the model starts
    prog('model', 0, 92.4e6);
    const K = await import('./kokoro.web.js');
    const [mjs, wasm] = await Promise.all([getFile(TJS + 'mjs', (l, t) => prog('mjs', l, t)), getFile(TJS + 'wasm', (l, t) => prog('wasm', l, t))]);
    K.env.wasmPaths = {
      mjs: URL.createObjectURL(new Blob([mjs], {type:'text/javascript'})),
      wasm: URL.createObjectURL(new Blob([wasm], {type:'application/wasm'})),
    };
    const tts = await K.KokoroTTS.from_pretrained(KOKORO_ID, {dtype:'q8', device:'wasm', progress_callback: e => {
      if (e && e.status === 'progress' && e.file) prog(e.file === 'onnx/model_quantized.onnx' ? 'model' : e.file, e.loaded || 0, e.total || 0);
    }});
    kokoro = tts;
    return tts;
  })();
  try { return await kokoroLoading; } finally { kokoroLoading = null; }
}

// all of Kokoro's voices are small (0.5 MB each): save them with the model, so switching works with no signal
async function saveKokoroVoices(list){
  try {
    const c = await caches.open('kokoro-voices');
    await Promise.all(list.map(async v => {
      const u = `https://huggingface.co/${KOKORO_ID}/resolve/main/voices/${v}.bin`;
      if (await c.match(u)) return;
      const r = await fetch(u); if (r.ok) await c.put(u, new Response(await r.arrayBuffer(), {headers:r.headers}));
    }));
  } catch (e) {}
}

/* ---------- Piper ---------- */
let ort = null, phon = null, piper = null; // piper = {id, cfg, sess}
async function loadPiper(voice, id){
  if (piper && piper.id === voice) return piper;
  const prog = tracker(id);
  const base = PIPER_HF + piperPath(voice);
  prog('model', 0, 63e6);
  if (!ort) {
    const m = await import('./ort.wasm.bundle.min.mjs');
    const o = m.default && m.default.InferenceSession ? m.default : m;
    o.env.wasm.numThreads = 1;
    o.env.wasm.wasmBinary = await getFile(ORTW, (l, t) => prog('ort', l, t));
    ort = o;
  }
  if (!phon) {
    const [{createPiperPhonemize}, wasm, data] = await Promise.all([
      import('./piper-phonemize.js'),
      getFile(PHON + 'wasm', (l, t) => prog('pw', l, t)),
      getFile(PHON + 'data', (l, t) => prog('pd', l, t)),
    ]);
    phon = {create:createPiperPhonemize, wasm, data};
  }
  const cfg = JSON.parse(new TextDecoder().decode(await getFile(base + '.json')));
  const model = await getFile(base, (l, t) => prog('model', l, t));
  const sess = await ort.InferenceSession.create(new Uint8Array(model), {executionProviders:['wasm']});
  piper = {id:voice, cfg, sess};
  return piper;
}
// one phonemizer for the whole session: making a fresh one per sentence copied 18 MB each time,
// which ran phones out of memory partway through a story (short directions still got through)
let phonMod = null, phonOut = [];
async function phonemizer(){
  if (!phonMod) phonMod = phon.create({
    print: d => phonOut.push(d),
    printErr: () => {},
    wasmBinary: phon.wasm,
    getPreloadedPackage: () => phon.data,
    locateFile: u => u,
    noExitRuntime: true,
  }).catch(e => { phonMod = null; throw e; });
  return phonMod;
}
async function phonemize(text, lang){
  const m = await phonemizer();
  phonOut = [];
  try { m.callMain(['-l', lang, '--input', JSON.stringify([{text}]), '--espeak_data', '/espeak-ng-data']); }
  catch (e) { phonMod = null; throw e; }
  const ids = [];
  for (const line of phonOut) { try { const j = JSON.parse(line); if (j.phoneme_ids) ids.push(...j.phoneme_ids); } catch (e) {} }
  if (!ids.length) { phonMod = null; throw new Error('phonemizer gave nothing'); }
  return ids;
}
async function piperSay(p, text, rate){
  const ids = await phonemize(text, p.cfg.espeak.voice);
  const inf = p.cfg.inference || {};
  const feeds = {
    input: new ort.Tensor('int64', BigInt64Array.from(ids, BigInt), [1, ids.length]),
    input_lengths: new ort.Tensor('int64', BigInt64Array.from([BigInt(ids.length)]), [1]),
    scales: new ort.Tensor('float32', Float32Array.from([inf.noise_scale ?? 0.667, (inf.length_scale ?? 1) / (rate || 1), inf.noise_w ?? 0.8]), [3]),
  };
  if (p.cfg.speaker_id_map && Object.keys(p.cfg.speaker_id_map).length) feeds.sid = new ort.Tensor('int64', BigInt64Array.from([0n]), [1]);
  const out = await p.sess.run(feeds);
  const pcm = (out.output || out[Object.keys(out)[0]]).data;
  return {pcm: new Float32Array(pcm), sr: p.cfg.audio.sample_rate};
}

/* ---------- messages: one job at a time, newest speech first ---------- */
let chain = Promise.resolve(), dropBefore = 0;
self.onmessage = ({data:m}) => {
  if (m.type === 'cancel') { dropBefore = m.gen; return; }
  chain = chain.then(() => job(m)).catch(() => {});
};
async function job(m){
  try {
    if (m.type === 'load') {
      let rtf = 0;
      if (m.engine === 'kokoro') {
        const t = await loadKokoro(m.id);
        await saveKokoroVoices(m.voices || [m.voice]);
        if (m.warm) { self.postMessage({type:'ready', id:m.id}); return; }
        // a speed check: how long this phone takes to make a sentence, against how long it is to hear
        const t0 = performance.now(), r = await t.generate('This is a quick speed check for Fieldlog.', {voice:m.voice});
        rtf = (performance.now() - t0) / 1000 / (r.audio.length / r.sampling_rate);
      } else {
        const p = await loadPiper(m.voice, m.id);
        if (m.warm) { self.postMessage({type:'ready', id:m.id}); return; }
        const t0 = performance.now(), r = await piperSay(p, 'This is a quick speed check for Fieldlog.', 1);
        rtf = (performance.now() - t0) / 1000 / (r.pcm.length / r.sr);
      }
      self.postMessage({type:'ready', id:m.id, rtf});
    } else if (m.type === 'say') {
      if (m.gen < dropBefore) { self.postMessage({type:'audio', id:m.id, skipped:true}); return; }
      let a;
      if (m.engine === 'kokoro') {
        const t = await loadKokoro(m.id);
        const r = await t.generate(m.text, {voice:m.voice, speed:m.rate || 1});
        a = {pcm:r.audio, sr:r.sampling_rate};
      } else a = await piperSay(await loadPiper(m.voice, m.id), m.text, m.rate);
      self.postMessage({type:'audio', id:m.id, pcm:a.pcm, sr:a.sr}, [a.pcm.buffer]);
    } else if (m.type === 'forget') {
      if (m.engine === 'kokoro') kokoro = null; else if (piper && piper.id === m.voice) piper = null;
      self.postMessage({type:'ready', id:m.id});
    }
  } catch (e) {
    self.postMessage({type:'error', id:m.id, msg:String(e && e.message || e)});
  }
}
