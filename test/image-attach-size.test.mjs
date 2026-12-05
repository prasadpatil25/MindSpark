// Attaching an image had no size limit, while every load dropped any image over
// 4,000,000 data-URL characters (safeImageUrl). A large transparent PNG - kept
// as PNG because JPEG would blacken its transparency - was accepted, shown and
// saved, then silently deleted the next time the map was opened. An attachment
// is now made to fit, and loading tolerates more than attaching produces, so
// images saved before the limit come back.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { loadFns, extractConst, extractFunction } from './helpers/load-app-fns.mjs';

const MAX = extractConst('MAX_IMAGE_CHARS');
const LOAD_MAX = extractConst('MAX_IMAGE_LOAD_CHARS');

// No DOM here: a canvas whose encodings grow with its pixel count is all the
// sizing logic needs. `png`, `jpeg` and `webp` are characters per pixel; a
// browser that cannot encode WebP hands back PNG, as real ones do.
function harness({ alpha, png, jpeg = png, webp = null }) {
  const made = [];
  const document = {
    createElement() {
      const cv = {
        width: 0, height: 0,
        getContext: () => ({
          drawImage() {}, imageSmoothingQuality: 'low',
          getImageData: () => ({ data: new Uint8ClampedArray([0, 0, 0, alpha ? 0 : 255]) }),
        }),
        toDataURL(type = 'image/png') {
          const px = cv.width * cv.height;
          if (type === 'image/webp' && webp == null) type = 'image/png';
          const per = { 'image/png': png, 'image/jpeg': jpeg, 'image/webp': webp }[type];
          return `data:${type};base64,` + 'A'.repeat(Math.min(Math.ceil(px * per), MAX + 10));   // only "over or not" matters
        },
      };
      made.push(cv);
      return cv;
    },
  };
  const { fitImageAttachment } = loadFns(['fitImageAttachment', 'imageAttachSize', 'encodeImageAttachment', 'imageHasAlpha'],
    { document, MAX_IMAGE_CHARS: MAX });
  return { fit: (w, h) => fitImageAttachment({ width: w, height: h }), made };
}

describe('an attached image always fits what a load keeps', () => {
  test('a small image is stored as before', () => {
    const h = harness({ alpha: true, png: 1 });
    const data = h.fit(800, 600);
    assert.match(data, /^data:image\/png/);
    assert.equal(h.made.length, 1, 'no extra work');
  });

  test('a transparent image too big as PNG becomes WebP, at full size', () => {
    const h = harness({ alpha: true, png: 2, webp: 1 });   // 1200x2400 PNG = 5.76M chars
    const data = h.fit(1200, 2400);
    assert.match(data, /^data:image\/webp/);
    assert.ok(data.length <= MAX);
    assert.equal(h.made.at(-1).width, 1200);
  });

  test('without WebP it is scaled down until the PNG fits', () => {
    const h = harness({ alpha: true, png: 2 });
    const data = h.fit(1200, 2400);
    assert.match(data, /^data:image\/png/, 'transparency is kept');
    assert.ok(data.length <= MAX, `${data.length} chars is over the limit`);
    const last = h.made.at(-1);
    assert.ok(last.width < 1200 && last.height < 2400);
    assert.ok(Math.abs(last.width / last.height - 0.5) < 0.01, 'the aspect ratio is kept');
  });

  test('an image that cannot be made to fit is refused, not stored', () => {
    const h = harness({ alpha: true, png: 1e9 });
    assert.equal(h.fit(1200, 1200), null);
    assert.ok(h.made.length <= 10, 'the search is bounded');
  });

  test('the attach path refuses instead of falling back to an unchecked file', () => {
    const fn = extractFunction('readImageFile');
    assert.match(fn, /fitImageAttachment\(img\)/);
    assert.doesNotMatch(fn, /catch\(e\)\{ data=reader\.result; \}/, 'the raw file used to be stored whatever its size');
    assert.match(fn, /reader\.result\.length<=MAX_IMAGE_CHARS/);
    assert.match(fn, /too large to attach/);
  });
});

describe('loading keeps images up to the higher load limit', () => {
  const { safeImageUrl } = loadFns(['safeImageUrl'], { SAFE_IMAGE_RE: extractConst('SAFE_IMAGE_RE'), MAX_IMAGE_LOAD_CHARS: LOAD_MAX });

  test('attaching produces less than a load tolerates', () => {
    assert.ok(LOAD_MAX > MAX);
  });

  test('an image saved before the limit (over 4M chars) now survives a load', () => {
    const old = 'data:image/png;base64,' + 'A'.repeat(4_000_001);
    assert.equal(safeImageUrl(old), old);
  });

  test('a pathological one is still dropped', () => {
    assert.equal(safeImageUrl('data:image/png;base64,' + 'A'.repeat(LOAD_MAX)), null);
  });
});
