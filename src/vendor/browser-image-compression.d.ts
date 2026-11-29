/**
 * `src/vendor/browser-image-compression.js` is a vendored copy of the published
 * UMD build, patched so its worker loader resolves same-origin instead of a
 * CDN. Re-export the upstream typings so callers keep full type information.
 */
import imageCompression from "browser-image-compression";

export default imageCompression;
