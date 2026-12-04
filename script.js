"use strict";

const formats = {
  facebook: { label: "Facebook", maxWidth: 2048, maxHeight: 2048 },
  x: { label: "Twitter/X", maxWidth: 1600, maxHeight: 1600, minRatio: 0.75, maxRatio: 2, photoBytes: 5_000_000 },
  instagram: { label: "Instagram", maxWidth: 1080, minRatio: 0.75, maxRatio: 1.91, photoBytes: 8_000_000 }
};

const mediaExtensions = new Map([
  ["jpg", "image/jpeg"], ["jpeg", "image/jpeg"], ["png", "image/png"],
  ["webp", "image/webp"], ["mp4", "video/mp4"]
]);
const extensionForMime = { "image/jpeg": "jpg", "image/png": "png", "video/mp4": "mp4" };
const maxImageBytes = 25_000_000;
const maxImagePixels = 40_000_000;
const maxAttachments = 40;
const xLimit = 280;
const instagramLimit = 2200;

const byId = (id) => document.getElementById(id);
const compose = byId("compose");
const caption = byId("caption");
const attachments = byId("attachments");
const platform = byId("platform");
const seoKeyword = byId("seo-keyword");
const imageOcr = byId("image-ocr");
const formatButton = byId("format-button");
const reset = byId("reset");
const dropzone = byId("dropzone");
const fileMessage = byId("file-message");
const formError = byId("form-error");
const outputHeading = byId("output-heading");
const emptyPreview = byId("empty-preview");
const emptyMessage = byId("empty-message");
const results = byId("results");
const resultPlatforms = byId("result-platforms");
const resultView = byId("result-view");
const status = byId("status");

const state = { files: [], result: [], urls: new Set(), busy: false, accepted: false, pendingImageEdits: new Set() };
let ocrLibraryPromise;
const segmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter() : null;
const wordSegmenter = segmenter && new Intl.Segmenter(undefined, { granularity: "word" });
const urlPattern = /(?:https?:\/\/|www\.)[^\s<>"“”‘’]+|(?<![\p{L}\p{N}@._-])(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+[\p{L}]{2,}(?![\p{L}\p{N}_-])(?::\d{1,5})?(?:[/?#][^\s<>"“”‘’]*)?/giu;
const basicEmoji = /\p{Emoji_Presentation}|[\p{Emoji}\p{Extended_Pictographic}]\uFE0F|[0-9#*]\uFE0F?\u20E3/u;
const unspacedScript = /^[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Thai}\p{Script_Extensions=Lao}\p{Script_Extensions=Khmer}\p{Script_Extensions=Myanmar}\p{P}\p{M}]+$/u;
const defaultPreviewMessage = "Add a post and choose a platform to get started.";

function element(tag, className, value) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value !== undefined) node.textContent = value;
  return node;
}

function charCount(value) {
  return Array.from(value).length;
}

function characterLabel(count) {
  return count.toLocaleString() + (count === 1 ? " character" : " characters");
}

function updateSourceCount() {
  byId("source-count").textContent = characterLabel(charCount(caption.value));
}

function setMessage(node, value) {
  node.textContent = value;
  node.hidden = !value;
}

function clearResults(message = defaultPreviewMessage) {
  for (const url of state.urls) URL.revokeObjectURL(url);
  state.urls.clear();
  state.result = [];
  state.accepted = false;
  resultView.replaceChildren();
  resultPlatforms.replaceChildren();
  resultPlatforms.hidden = true;
  results.hidden = true;
  emptyPreview.hidden = false;
  emptyMessage.textContent = message;
}

function sourceChanged() {
  setMessage(formError, "");
  if (state.result.length) clearResults("Your input changed. Reformat the post to refresh this preview.");
}

function setBusy(busy, label = "Prepare proposals") {
  state.busy = busy;
  for (const control of [caption, attachments, platform, seoKeyword, imageOcr, formatButton, reset]) control.disabled = busy;
  for (const button of byId("attachment-list").querySelectorAll("button")) button.disabled = busy;
  for (const control of resultView.querySelectorAll("button, input")) control.disabled = busy;
  formatButton.firstElementChild.textContent = label;
  compose.setAttribute("aria-busy", String(busy));
}

function renderFiles() {
  const list = byId("attachment-list");
  list.replaceChildren();
  for (const [index, file] of state.files.entries()) {
    const item = element("li");
    const name = element("span", "", file.name);
    const remove = element("button", "text-button", "Remove");
    remove.type = "button";
    remove.disabled = state.busy;
    remove.setAttribute("aria-label", "Remove " + file.name);
    remove.addEventListener("click", () => {
      state.files.splice(index, 1);
      setMessage(fileMessage, "");
      sourceChanged();
      renderFiles();
      const remaining = list.querySelectorAll("button");
      (remaining[Math.min(index, remaining.length - 1)] || attachments).focus();
    });
    item.append(name, remove);
    list.append(item);
  }
  list.hidden = !state.files.length;
}

function fileExtension(file) {
  return file.name.split(".").pop().toLowerCase();
}

async function addFiles(files) {
  if (state.busy || !files.length) return;
  setBusy(true, "Reading files…");
  const warnings = [];
  let textFiles = 0;
  let mediaFiles = 0;
  try {
    for (const file of files) {
      const extension = fileExtension(file);
      const mime = mediaExtensions.get(extension);
      if (!file.size) {
        warnings.push(file.name + " is empty.");
      } else if (extension === "txt") {
        if (file.size > 1_000_000) {
          warnings.push(file.name + " is too large for a caption. TXT files can be up to 1 MB.");
          continue;
        }
        try {
          const value = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
          if (!value.trim()) {
            warnings.push(file.name + " contains no caption text.");
            continue;
          }
          caption.value += (caption.value ? "\n\n" : "") + value;
          textFiles += 1;
        } catch {
          warnings.push(file.name + " could not be read. Save it as UTF-8 plain text and try again.");
        }
      } else if (!mime) {
        warnings.push(file.name + " is unsupported. Choose a TXT, JPG, PNG, WebP, or MP4 file.");
      } else if (mime.startsWith("image/") && file.size > maxImageBytes) {
        warnings.push(file.name + " exceeds the 25 MB photo limit.");
      } else if (state.files.length >= maxAttachments) {
        warnings.push(file.name + " could not be added. Choose up to " + maxAttachments + " media files.");
      } else {
        state.files.push(file);
        mediaFiles += 1;
      }
    }
    if (textFiles || mediaFiles) sourceChanged();
    updateSourceCount();
    renderFiles();
    if (textFiles) warnings.unshift(textFiles === 1 ? "TXT file added to the caption." : "TXT files added to the caption.");
    fileMessage.classList.toggle("is-warning", warnings.length > Number(Boolean(textFiles)));
    setMessage(fileMessage, warnings.join(" "));
    if (!warnings.length && mediaFiles) status.textContent = mediaFiles + (mediaFiles === 1 ? " attachment added." : " attachments added.");
  } finally {
    setBusy(false);
  }
}

function plainXWeight(value) {
  if (/^[\x00-\x7f]*$/u.test(value)) return value.length;
  let count = 0;
  for (const item of segmenter ? segmenter.segment(value) : value) {
    const grapheme = item.segment ?? item;
    if (basicEmoji.test(grapheme)) {
      count += 2;
      continue;
    }
    for (const char of grapheme) {
      const point = char.codePointAt(0);
      const single = point <= 0x10ff
        || (point >= 0x2000 && point <= 0x200d)
        || (point >= 0x2010 && point <= 0x201f)
        || (point >= 0x2032 && point <= 0x2037);
      count += single ? 1 : 2;
    }
  }
  return count;
}

function urlTail(candidate) {
  let link = candidate.replace(/[.,!?;:'…。，！？]+$/u, "");
  for (const [open, close] of [["(", ")"], ["[", "]"], ["{", "}"]]) {
    const excess = link.split(close).length - link.split(open).length;
    let trailing = 0;
    while (trailing < excess && link.at(-1) === close) {
      link = link.slice(0, -1);
      trailing += 1;
    }
  }
  return candidate.slice(link.length);
}

function xWeight(value) {
  const text = value.normalize("NFC");
  let count = 0;
  let end = 0;
  for (const match of text.matchAll(urlPattern)) {
    count += plainXWeight(text.slice(end, match.index)) + 23 + plainXWeight(urlTail(match[0]));
    end = match.index + match[0].length;
  }
  return count + plainXWeight(text.slice(end));
}

function* xTokens(value) {
  for (const match of value.matchAll(/\s+|\S+/gu)) {
    const token = match[0];
    if (wordSegmenter && !/[#@]/u.test(token) && unspacedScript.test(token) && xWeight(token) > xLimit) {
      for (const part of wordSegmenter.segment(token)) yield part.segment;
    } else {
      yield token;
    }
  }
}

function splitForX(value) {
  if (xWeight(value) <= xLimit) return [value];
  const parts = [];
  let current = "";
  let weight = 0;
  let spacing = "";
  for (const token of xTokens(value)) {
    if (/^\s/u.test(token)) {
      spacing = token;
      continue;
    }
    const tokenWeight = xWeight(token);
    const spacingWeight = xWeight(spacing);
    if (current && weight + spacingWeight + tokenWeight > xLimit) {
      parts.push(current);
      current = "";
      weight = 0;
    }
    if (current || (!parts.length && spacingWeight + tokenWeight <= xLimit)) {
      current += spacing;
      weight += spacingWeight;
    }
    current += token;
    weight += tokenWeight;
    spacing = "";
  }
  if (current) parts.push(current + (weight + xWeight(spacing) <= xLimit ? spacing : ""));
  return parts.length ? parts : [value];
}

function formatInstagramCaption(value) {
  const hashtags = [];
  const body = value.replace(/(^|\s)(#[\p{L}\p{N}_\p{M}]+)([.,!?;:…]*)/gu, (match, spacing, hashtag, punctuation) => {
    hashtags.push(hashtag + punctuation);
    return spacing;
  });
  if (!hashtags.length) return { text: value, hashtagsMoved: false };

  const cleanedBody = body
    .replace(/[ \t]+(?=\n|$)/gu, "")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
  return {
    text: [cleanedBody, hashtags.join(" ")].filter(Boolean).join("\n\n"),
    hashtagsMoved: true
  };
}

function makeSeoHashtag(value) {
  const phrase = value.trim().normalize("NFC")
    .replace(/\s+/gu, "_")
    .replace(/[^\p{L}\p{N}_]/gu, "")
    .replace(/_+/gu, "_")
    .replace(/^_|_$/gu, "");
  return phrase ? "#" + phrase : "";
}

function loadOcrLibrary() {
  if (window.Tesseract) return Promise.resolve(window.Tesseract);
  if (!ocrLibraryPromise) {
    ocrLibraryPromise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js";
      script.async = true;
      script.onload = () => resolve(window.Tesseract);
      script.onerror = () => reject(new Error("Could not load the local OCR library. Check your internet connection and try again."));
      document.head.append(script);
    });
  }
  return ocrLibraryPromise;
}

async function createOcrWorker() {
  const tesseract = await loadOcrLibrary();
  if (!tesseract) throw new Error("The OCR library did not initialize.");
  return tesseract.createWorker("eng", 1, {
    workerPath: "https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/worker.min.js",
    corePath: "https://cdn.jsdelivr.net/npm/tesseract.js-core@5.1.1/tesseract-core-simd-lstm.wasm.js",
    langPath: "https://tessdata.projectnaptha.com/4.0.0"
  });
}

async function detectImageText(worker, item, keyword) {
  const { data } = await worker.recognize(item.blob);
  const lines = data.lines
    .filter((line) => line.text.trim() && line.bbox)
    .slice(0, 30)
    .map((line, index) => {
      const original = line.text.trim();
      const suggestsKeyword = index === 0 && keyword
        && !original.toLocaleLowerCase().includes(keyword.toLocaleLowerCase());
      return {
        original,
        replacement: suggestsKeyword ? original + " — " + keyword : original,
        bbox: line.bbox
      };
    });
  item.ocrLines = lines;
  return lines;
}

async function renderImageTextEdits(item) {
  const changedLines = (item.ocrLines || []).filter((line) => line.replacement.trim() !== line.original);
  if (!changedLines.length) return null;

  const photo = await loadPhoto(item.blob);
  const canvas = document.createElement("canvas");
  canvas.width = photo.naturalWidth;
  canvas.height = photo.naturalHeight;
  try {
    const ctx = canvas.getContext("2d");
    ctx.drawImage(photo, 0, 0);
    for (const line of changedLines) {
      const { x0, y0, x1, y1 } = line.bbox;
      const x = Math.max(0, Math.floor(x0 - 4));
      const y = Math.max(0, Math.floor(y0 - 3));
      const width = Math.min(canvas.width - x, Math.ceil(x1 - x0 + 8));
      const height = Math.min(canvas.height - y, Math.ceil(y1 - y0 + 6));
      ctx.fillStyle = "#fff";
      ctx.fillRect(x, y, width, height);
      const label = line.replacement.trim();
      let fontSize = Math.max(7, Math.floor(height * 0.72));
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      do {
        ctx.font = "600 " + fontSize + "px Arial, sans-serif";
        if (ctx.measureText(label).width <= Math.max(1, width - 8)) break;
        fontSize -= 1;
      } while (fontSize > 7);
      ctx.fillStyle = "#182b24";
      ctx.fillText(label, x + width / 2, y + height / 2, Math.max(1, width - 8));
    }
    return await canvasBlob(canvas, item.mime === "image/png" ? "image/png" : "image/jpeg", 0.94);
  } finally {
    photo.removeAttribute("src");
    canvas.width = 1;
    canvas.height = 1;
  }
}

function loadPhoto(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const photo = new Image();
    photo.onload = () => {
      URL.revokeObjectURL(url);
      resolve(photo);
    };
    photo.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("The browser could not open this photo."));
    };
    photo.src = url;
  });
}

async function checkStillPhoto(file, mime) {
  const bytes = mime === "image/png"
    ? await file.arrayBuffer()
    : await file.slice(0, 32).arrayBuffer();
  const data = new DataView(bytes);
  const valid = {
    "image/jpeg": data.byteLength >= 3 && data.getUint16(0) === 0xffd8 && data.getUint8(2) === 0xff,
    "image/png": data.byteLength >= 8 && data.getUint32(0) === 0x89504e47 && data.getUint32(4) === 0x0d0a1a0a,
    "image/webp": data.byteLength >= 16 && data.getUint32(0) === 0x52494646 && data.getUint32(8) === 0x57454250
  };
  if (!valid[mime]) throw new Error("The file contents do not match the photo extension.");
  if (mime === "image/png") {
    for (let start = 8; start + 12 <= data.byteLength;) {
      const chunk = data.getUint32(start + 4);
      if (chunk === 0x6163544c) throw new Error("Animated PNG is unsupported. Export a still image or MP4.");
      if (chunk === 0x49444154) break;
      start += data.getUint32(start) + 12;
    }
  }
  if (mime === "image/webp" && data.byteLength > 20
      && data.getUint32(12) === 0x56503858 && (data.getUint8(20) & 2)) {
    throw new Error("Animated WebP is unsupported. Export a still image or MP4.");
  }
}

function canvasBlob(canvas, mime, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("The browser could not export the photo."));
    }, mime, quality);
  });
}

function fitPhoto(photo, width, height, mime, canvas) {
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  const scale = Math.min(width / photo.naturalWidth, height / photo.naturalHeight, 1);
  const photoWidth = Math.max(1, Math.round(photo.naturalWidth * scale));
  const photoHeight = Math.max(1, Math.round(photo.naturalHeight * scale));
  const x = Math.floor((width - photoWidth) / 2);
  const y = Math.floor((height - photoHeight) / 2);
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, width, height);
  if (mime === "image/png") ctx.clearRect(x, y, photoWidth, photoHeight);
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(photo, x, y, photoWidth, photoHeight);
}

async function formatPhoto(file, mime, photo, key) {
  const rule = formats[key];
  const oldWidth = photo.naturalWidth;
  const oldHeight = photo.naturalHeight;
  const ratio = oldWidth / oldHeight;
  const frameWidth = ratio < rule.minRatio ? Math.ceil(oldHeight * rule.minRatio) : oldWidth;
  const frameHeight = ratio > rule.maxRatio ? Math.ceil(oldWidth / rule.maxRatio) : oldHeight;
  const padded = frameWidth !== oldWidth || frameHeight !== oldHeight;
  const scale = Math.min(1, rule.maxWidth / frameWidth, (rule.maxHeight || Infinity) / frameHeight);
  let width = Math.max(1, Math.floor(frameWidth * scale));
  let height = Math.max(1, Math.round(frameHeight * scale));
  if (width / height > rule.maxRatio) height = Math.ceil(width / rule.maxRatio);
  if (width / height < rule.minRatio) height = Math.max(1, Math.floor(width / rule.minRatio));

  const limit = rule.photoBytes || Infinity;
  const output = { file, blob: file, mime, width, height, changes: [] };
  if (!padded && scale === 1 && mime !== "image/webp" && file.size <= limit) return output;
  if (padded) output.changes.push("Padded to fit");
  if (mime === "image/webp") output.mime = "image/jpeg";

  const canvas = document.createElement("canvas");
  try {
    fitPhoto(photo, width, height, output.mime, canvas);
    output.blob = await canvasBlob(canvas, output.mime, 0.94);
    if (output.blob.size > limit) {
      output.mime = "image/jpeg";
      output.changes.push("Reduced file size");
      while (output.blob.size > limit) {
        fitPhoto(photo, width, height, output.mime, canvas);
        for (const quality of [0.92, 0.8, 0.64]) {
          output.blob = await canvasBlob(canvas, output.mime, quality);
          if (output.blob.size <= limit) break;
        }
        if (output.blob.size <= limit) break;
        if (width === 1 && height === 1) throw new Error("The photo could not fit the file size limit.");
        width = Math.max(1, Math.floor(width * 0.8));
        height = Math.max(1, Math.floor(height * 0.8));
      }
    }
    output.width = width;
    output.height = height;
    if (width < frameWidth || height < frameHeight) output.changes.push("Resized");
    if (output.mime !== mime) output.changes.push("Converted to JPG");
    return output;
  } finally {
    canvas.width = 1;
    canvas.height = 1;
  }
}

function mediaGroups(media, key) {
  if (key === "facebook") return media.length ? [media] : [];
  if (key === "instagram") {
    const groups = [];
    for (let i = 0; i < media.length; i += 20) groups.push(media.slice(i, i + 20));
    return groups;
  }

  const groups = [];
  let group = [];
  let hasVideo = false;
  for (const item of media) {
    const isVideo = item.mime === "video/mp4";
    if (group.length === 4 || (isVideo && hasVideo)) {
      groups.push(group);
      group = [];
      hasVideo = false;
    }
    group.push(item);
    hasVideo ||= isVideo;
  }
  if (group.length) groups.push(group);
  return groups;
}

function buildResult(result, input, seoTag) {
  const { key, media, notes } = result;
  const text = input.trim() ? input : "";
  const tagAlreadyPresent = seoTag && text.toLocaleLowerCase().includes(seoTag.toLocaleLowerCase());
  const tagAdded = Boolean(seoTag && !tagAlreadyPresent);
  const optimizedText = tagAdded ? [text, seoTag].filter(Boolean).join("\n\n") : text;
  const instagramCaption = key === "instagram" && optimizedText ? formatInstagramCaption(optimizedText) : null;
  const captionText = instagramCaption ? instagramCaption.text : optimizedText;
  const parts = key === "x" && optimizedText ? splitForX(optimizedText) : [captionText];
  const originalParts = key === "x" && text ? splitForX(text) : [text];
  const groups = mediaGroups(media, key);
  const length = Math.max(parts.length, originalParts.length, groups.length);
  result.posts = Array.from({ length }, (_, index) => ({
    text: parts[index] || "",
    proposedText: parts[index] || "",
    originalText: originalParts[index] || "",
    highlightHashtags: key === "instagram",
    addedSeoTag: tagAdded ? seoTag : "",
    media: groups[index] || []
  }));
  if (tagAdded) notes.push("SEO hashtag " + seoTag + " is proposed for review; it will not be applied until you approve the proposal.");
  if (key === "x") {
    if (parts.length > 1) notes.push("The caption was split at word boundaries. Publish the drafts in order as a thread.");
    if (parts.some((part) => xWeight(part) > xLimit)) {
      notes.push("At least one draft contains a single item that exceeds the limit. Edit that text in the original caption, then reformat.");
    }
    if (groups.length > 1) notes.push("Attachments were distributed across drafts in their original order.");
  }
  if (key === "instagram") {
    if (instagramCaption?.hashtagsMoved) {
      notes.push("Hashtags were grouped at the end of the caption to keep the opening lines clear.");
    }
    if (!media.length) notes.push("An Instagram feed post needs a photo or video. Add one before publishing this caption.");
    if (charCount(captionText) > instagramLimit) {
      notes.push("The caption exceeds 2,200 characters. Edit the original caption and reformat before publishing.");
    }
    const shapes = new Set(media.filter((item) => item.width).map((item) => Math.round(item.width / item.height * 100)));
    if (shapes.size > 1) notes.push("Photo shapes vary. Check the carousel crop in Instagram and use its mixed-size option if available.");
    if (groups.length > 1) notes.push("The media exceeds 20 items. Publish the groups as separate posts.");
  }
  if (media.some((item) => item.ocrLines?.length)) {
    notes.push("Image text was read with English OCR. Verify the detected wording and the visible white patches before approval.");
  }
  if (media.some((item) => item.mime === "video/mp4")) {
    notes.push("MP4s were carried through unchanged. Check the video crop, duration, and upload requirements in " + formats[key].label + ".");
  }
  return result;
}

async function reformat(keys, text, media, keyword, readImageText) {
  const versions = keys.map((key) => ({ key, media: [], notes: [] }));
  const seoTag = makeSeoHashtag(keyword);
  let ocrWorker = null;
  let ocrError = null;
  try {
    for (const file of media) {
      const mime = mediaExtensions.get(fileExtension(file));
      if (mime === "video/mp4") {
        for (const version of versions) version.media.push({ file, blob: file, mime, changes: [] });
        continue;
      }
      let photo;
      try {
        await checkStillPhoto(file, mime);
        photo = await loadPhoto(file);
        if (photo.naturalWidth * photo.naturalHeight > maxImagePixels) {
          throw new Error("Photos can be up to 40 megapixels.");
        }
      } catch (error) {
        for (const version of versions) version.notes.push(file.name + ": " + error.message);
        continue;
      }
      for (const version of versions) {
        try {
          const item = await formatPhoto(file, mime, photo, version.key);
          if (readImageText) {
            try {
              if (!ocrWorker && !ocrError) ocrWorker = await createOcrWorker();
              if (ocrError) throw ocrError;
              await detectImageText(ocrWorker, item, keyword.trim());
              item.proposedBlob = await renderImageTextEdits(item);
              if (!item.ocrLines.length) version.notes.push(file.name + ": OCR did not find readable English text.");
            } catch (error) {
              if (!ocrWorker) ocrError = error;
              version.notes.push(file.name + ": OCR proposal unavailable. " + error.message);
            }
          }
          version.media.push(item);
        } catch (error) {
          version.notes.push(file.name + ": " + error.message);
        }
      }
      photo.removeAttribute("src");
    }
    return versions.map((version) => buildResult(version, text, seoTag));
  } finally {
    if (ocrWorker) await ocrWorker.terminate();
  }
}

function objectUrl(blob) {
  const url = URL.createObjectURL(blob);
  state.urls.add(url);
  return url;
}

function downloadName(item, key) {
  const base = item.file.name.replace(/\.[^.]+$/, "").replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_");
  return (base || "attachment") + "-" + key + "." + extensionForMime[item.mime];
}

function renderMedia(item, key) {
  const figure = element("figure");
  const url = item.previewUrl ||= objectUrl(item.proposedBlob || item.blob);
  const isVideo = item.mime === "video/mp4";
  const preview = element(isVideo ? "video" : "img");
  if (isVideo) {
    preview.controls = true;
    preview.playsInline = true;
    preview.preload = "metadata";
    preview.setAttribute("aria-label", "Preview of " + item.file.name);
    preview.addEventListener("error", () => {
      preview.replaceWith(element("p", "result-meta video-error", "This browser could not preview the MP4. You can still download the original file."));
    });
  } else {
    preview.alt = "Preview of " + item.file.name;
    preview.loading = "lazy";
  }
  preview.src = url;
  item.previewElement = preview;

  const details = element("figcaption");
  details.append(element("strong", "", item.file.name));
  const size = isVideo ? "MP4 · Original file" : item.width + " × " + item.height + " px · " + extensionForMime[item.mime].toUpperCase();
  const changes = [size, ...(item.changes.length || isVideo ? item.changes : ["Original file"])];
  details.append(element("p", "result-meta", changes.join(" · ")));
  if (item.ocrLines?.length && !state.accepted) {
    const edits = element("div", "ocr-edits");
    edits.append(element("h5", "", "Detected image text · review the replacement"));
    for (const [index, line] of item.ocrLines.entries()) {
      const row = element("div", "ocr-line");
      row.append(element("p", "", "Detected: " + line.original));
      const label = element("label", "", "Proposed wording");
      const input = element("input");
      input.type = "text";
      input.maxLength = 140;
      input.value = line.replacement;
      input.setAttribute("aria-label", "Replacement for detected image text " + (index + 1));
      input.classList.toggle("is-changed", line.replacement !== line.original);
      input.addEventListener("change", async () => {
        line.replacement = input.value;
        input.classList.remove("is-invalid");
        input.classList.toggle("is-changed", line.replacement !== line.original);
        const update = (async () => {
          item.proposedBlob = await renderImageTextEdits(item);
          if (item.previewUrl) {
            URL.revokeObjectURL(item.previewUrl);
            state.urls.delete(item.previewUrl);
          }
          item.previewUrl = objectUrl(item.proposedBlob || item.blob);
          item.previewElement.src = item.previewUrl;
        })();
        state.pendingImageEdits.add(update);
        try {
          await update;
          status.textContent = "Image text preview updated. Approve the proposal to use it.";
        } catch (error) {
          item.proposedBlob = null;
          item.previewElement.src = item.blobUrl ||= objectUrl(item.blob);
          input.classList.add("is-invalid");
          setMessage(formError, "Could not preview the image text edit: " + error.message);
        } finally {
          state.pendingImageEdits.delete(update);
        }
      });
      label.append(input);
      row.append(label);
      edits.append(row);
    }
    details.append(edits);
  }
  if (state.accepted) {
    const download = element("a", "secondary-button", "Download");
    download.href = item.downloadUrl ||= objectUrl(item.blob);
    download.download = downloadName(item, key);
    download.setAttribute("aria-label", "Download " + item.file.name + " for " + formats[key].label);
    details.append(download);
  } else {
    details.append(element("p", "result-meta", "Downloads unlock after you approve the proposal."));
  }
  if (item.ocrLines?.length && !state.accepted) {
    const comparison = element("div", "media-comparison");
    const original = element("div", "comparison-card");
    const originalPreview = element("img");
    originalPreview.src = item.originalPreviewUrl ||= objectUrl(item.blob);
    originalPreview.alt = "Image before text edit " + item.file.name;
    original.append(originalPreview, element("p", "", "Before text edit"));
    const proposed = element("div", "comparison-card");
    proposed.append(preview, element("p", "", "Proposed"));
    comparison.append(original, proposed);
    figure.append(comparison, details);
  } else {
    figure.append(preview, details);
  }
  return figure;
}

function appendCaptionProposal(node, value, highlightHashtags, addedSeoTag) {
  if (!highlightHashtags && !addedSeoTag) {
    node.textContent = value;
    return;
  }
  const hashtagPattern = /#[\p{L}\p{N}_\p{M}]+/gu;
  let end = 0;
  for (const match of value.matchAll(hashtagPattern)) {
    node.append(document.createTextNode(value.slice(end, match.index)));
    if (highlightHashtags || match[0].toLocaleLowerCase() === addedSeoTag.toLocaleLowerCase()) {
      node.append(element("strong", "", match[0]));
    } else {
      node.append(document.createTextNode(match[0]));
    }
    end = match.index + match[0].length;
  }
  node.append(document.createTextNode(value.slice(end)));
}

async function applyProposals() {
  await Promise.all(state.pendingImageEdits);
  if (resultView.querySelector(".ocr-line input.is-invalid")) {
    throw new Error("Fix image preview errors before approving the proposal.");
  }
  for (const result of state.result) {
    for (const post of result.posts) {
      post.text = post.proposedText;
      for (const item of post.media) {
        if (item.proposedBlob) {
          item.blob = item.proposedBlob;
          item.proposedBlob = null;
          item.changes.push("Image text replaced");
        }
      }
    }
  }
  state.accepted = true;
  status.textContent = "Approved proposals applied. Downloads are ready.";
}

async function copyCaption(value, display) {
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    const field = element("textarea", "sr-only");
    field.value = value;
    document.body.append(field);
    const previous = document.activeElement;
    field.select();
    let copied = false;
    try {
      copied = document.execCommand("copy");
    } catch {
      // Some browsers disable clipboard commands.
    } finally {
      field.remove();
      previous.focus();
    }
    if (!copied) {
      const selection = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(display);
      selection.removeAllRanges();
      selection.addRange(range);
    }
    return copied;
  }
}

function renderPost(post, index, length, key) {
  const article = element("article", "post");
  const top = element("div", "post-heading");
  top.append(element("h4", "", length > 1 ? "Draft " + (index + 1) + " of " + length : "Draft"));
  article.append(top);
  if (post.text) {
    if (state.accepted) {
      const display = element("p", "result-caption", post.text);
      const copy = element("button", "secondary-button", "Copy caption");
      copy.type = "button";
      copy.addEventListener("click", async () => {
        const copied = await copyCaption(post.text, display);
        copy.textContent = copied ? "Copied" : "Caption selected";
        status.textContent = copied ? "Caption copied." : "Caption selected. Use your device’s copy command.";
      });
      top.append(copy);
      article.append(display);
    } else {
      article.append(element("p", "result-meta", "Original caption"));
      article.append(element("p", "result-caption", post.originalText));
      article.append(element("p", "result-meta", post.text === post.originalText ? "Proposed caption · no text changes" : "Proposed caption · changed words are bold"));
      const proposal = element("p", "proposal-caption");
      appendCaptionProposal(proposal, post.proposedText, post.highlightHashtags, post.addedSeoTag);
      article.append(proposal);
    }
    const count = key === "x" ? "Estimated count " + xWeight(post.text) + " / " + xLimit
      : key === "instagram" ? charCount(post.text).toLocaleString() + " / 2,200 characters"
        : characterLabel(charCount(post.text));
    article.append(element("p", "result-meta", count));
  }
  if (post.media.length) {
    const gallery = element("div", "result-media");
    for (const item of post.media) gallery.append(renderMedia(item, key));
    article.append(gallery);
  }
  return article;
}

function renderResult(key) {
  const result = state.result.find((version) => version.key === key);
  for (const button of resultPlatforms.children) button.setAttribute("aria-pressed", String(button.dataset.key === key));
  resultView.replaceChildren();
  const heading = element("div", "result-heading");
  heading.append(element("h3", "", formats[key].label));
  resultView.append(heading);
  if (!state.accepted) {
    const review = element("div", "proposal-banner");
    review.append(element("p", "", "Review every caption and image preview. SEO hashtags are rule-based suggestions from your keyword; OCR only detects text and does not verify its accuracy."));
    const actions = element("div", "proposal-actions");
    const approve = element("button", "approve-button", "Approve & apply all proposals");
    approve.type = "button";
    approve.addEventListener("click", async () => {
      setBusy(true, "Applying…");
      try {
        await applyProposals();
        renderResult(key);
      } catch (error) {
        setMessage(formError, "Could not apply the image edits: " + error.message);
      } finally {
        setBusy(false);
      }
    });
    const discard = element("button", "", "Discard proposals");
    discard.type = "button";
    discard.addEventListener("click", () => clearResults("Proposal discarded. Your original caption and files are unchanged."));
    actions.append(approve, discard);
    review.append(actions);
    resultView.append(review);
  }
  if (result.notes.length) {
    const notes = element("ul", "result-notes");
    for (const note of result.notes) notes.append(element("li", "", note));
    resultView.append(notes);
  }
  const posts = result.posts.filter((post) => post.text || post.media.length);
  for (const [index, post] of posts.entries()) resultView.append(renderPost(post, index, posts.length, key));
  if (!posts.length) resultView.append(element("p", "result-meta", "There is no formatted draft. Check the attachments and try again."));
}

function renderResults() {
  resultPlatforms.hidden = state.result.length < 2;
  for (const { key } of state.result) {
    const button = element("button", "", formats[key].label);
    button.type = "button";
    button.dataset.key = key;
    button.addEventListener("click", () => renderResult(key));
    resultPlatforms.append(button);
  }
  renderResult(state.result[0].key);
  emptyPreview.hidden = true;
  results.hidden = false;
}

compose.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (state.busy) return;
  if (!caption.value.trim() && !state.files.length) {
    setMessage(formError, "Add a caption or attach a file first.");
    caption.focus();
    return;
  }
  sourceChanged();
  clearResults("Formatting your post…");
  setBusy(true, "Formatting…");
  try {
    const keys = platform.value === "all" ? Object.keys(formats) : [platform.value];
    state.result = await reformat(keys, caption.value, state.files, seoKeyword.value, imageOcr.checked);
    renderResults();
    outputHeading.focus();
    status.textContent = "Proposals ready for review.";
  } catch (error) {
    clearResults();
    setMessage(formError, "The post could not be formatted: " + error.message);
  } finally {
    setBusy(false);
  }
});

caption.addEventListener("input", () => {
  updateSourceCount();
  sourceChanged();
});
platform.addEventListener("change", sourceChanged);
seoKeyword.addEventListener("input", sourceChanged);
imageOcr.addEventListener("change", sourceChanged);
reset.addEventListener("click", () => {
  caption.value = "";
  seoKeyword.value = "";
  imageOcr.checked = true;
  attachments.value = "";
  state.files = [];
  updateSourceCount();
  renderFiles();
  setMessage(formError, "");
  setMessage(fileMessage, "");
  clearResults();
  caption.focus();
});
attachments.addEventListener("change", () => {
  const files = Array.from(attachments.files);
  attachments.value = "";
  addFiles(files);
});
dropzone.addEventListener("dragover", (event) => {
  if (!event.dataTransfer.types.includes("Files")) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = state.busy ? "none" : "copy";
  dropzone.classList.toggle("is-dragging", !state.busy);
});
dropzone.addEventListener("dragleave", (event) => {
  if (!dropzone.contains(event.relatedTarget)) dropzone.classList.remove("is-dragging");
});
dropzone.addEventListener("drop", (event) => {
  event.preventDefault();
  dropzone.classList.remove("is-dragging");
  addFiles(Array.from(event.dataTransfer.files));
});
