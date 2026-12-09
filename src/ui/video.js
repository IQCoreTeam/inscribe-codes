// Turn a picked video into what SolTube stores: a small H.264 + AAC mp4 and a
// poster frame. Encoding runs in the browser through WebCodecs (mediabunny);
// nothing leaves the page here.
import { Input, Output, Conversion, BlobSource, BufferTarget, Mp4OutputFormat, ALL_FORMATS } from "mediabunny";
import { compressImage } from "./image.js";

// Every upload is brought down to this. Bitrate, not resolution, decides the
// size: about (video + audio bitrate) * seconds / 8 bytes.
const HEIGHT = 480, VIDEO_BITRATE = 600000;
// Mono: Chrome's AAC encoder fails now and then on stereo at this bitrate.
const AUDIO_BITRATE = 48000;

// The frame shown before the video plays, read from the source file.
async function posterOf(file) {
  const url = URL.createObjectURL(file);
  try {
    const el = Object.assign(document.createElement("video"), { muted: true, playsInline: true, preload: "auto", src: url });
    const wait = (event) => new Promise((resolve, reject) => {
      el.addEventListener(event, resolve, { once: true });
      el.addEventListener("error", () => reject(new Error("this browser cannot read that video")), { once: true });
    });
    await wait("loadeddata");
    el.currentTime = Math.min(1, el.duration / 2);
    await wait("seeked");
    const canvas = Object.assign(document.createElement("canvas"), { width: el.videoWidth, height: el.videoHeight });
    canvas.getContext("2d").drawImage(el, 0, 0);
    const image = await compressImage(canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height), { maxEdge: 320, quality: 60 });
    return { poster: new Blob([image.bytes], { type: image.mime }), dur: Math.round(el.duration), height: el.videoHeight };
  } finally {
    URL.revokeObjectURL(url);
  }
}

// onProgress gets 0..1 while the mp4 is encoded. The moov atom is written
// first so the gateway can stream the result by byte range.
export async function prepareVideo(file, onProgress) {
  const { poster, dur, height } = await posterOf(file);
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: "in-memory" }), target: new BufferTarget() });
  const conversion = await Conversion.init({
    input: new Input({ source: new BlobSource(file), formats: ALL_FORMATS }), output,
    // Never upscale: a source already below the target keeps its own height.
    video: (track) => ({ height: Math.min(HEIGHT, track.displayHeight), fit: "contain", codec: "avc", bitrate: VIDEO_BITRATE }),
    audio: { codec: "aac", numberOfChannels: 1, bitrate: AUDIO_BITRATE },
  });
  if (!conversion.isValid) {
    throw new Error("this video cannot be converted in this browser: " + conversion.discardedTracks.map((d) => d.reason).join(", "));
  }
  conversion.onProgress = onProgress;
  await conversion.execute();
  return { mp4: new Blob([output.target.buffer], { type: "video/mp4" }), poster, dur, res: Math.min(HEIGHT, height) };
}
