# Downloadable voices: where these files come from

- `kokoro.web.js`: kokoro-js 1.2.1 (Apache-2.0), bundling transformers.js 3.5.1 (Apache-2.0) and phonemizer (espeak-ng, GPL-3.0). Model: onnx-community/Kokoro-82M-v1.0-ONNX (Apache-2.0), fetched from Hugging Face when the person downloads it.
- `ort.wasm.bundle.min.mjs`: onnxruntime-web 1.31.1 (MIT). Its .wasm is fetched from jsDelivr on download.
- `piper-phonemize.js`: piper_phonemize Emscripten glue from @mintplex-labs/piper-tts-web 1.0.5 (MIT), matching @diffusionstudio/piper-wasm 1.0.0 (MIT; espeak-ng data, GPL-3.0), fetched from jsDelivr on download.
- Piper voices: rhasspy/piper-voices on Hugging Face (each voice has its own MODEL_CARD and licence).
- `tts-worker.js`: Roadlore's own code.
