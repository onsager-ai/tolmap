/** Keep indexing, the first SVG paint, and loader removal in separate frames. */
export function openMapInFrames<T>(
  read: () => T,
  load: (document: T) => void,
  paint: () => void,
  onFirstPaint: () => void,
): () => void {
  let frame = requestAnimationFrame(index);
  function index() {
    const document = read();
    load(document);
    frame = requestAnimationFrame(() => {
      if (read() !== document) {
        index();
        return;
      }
      paint();
      frame = requestAnimationFrame(onFirstPaint);
    });
  }
  return () => cancelAnimationFrame(frame);
}
