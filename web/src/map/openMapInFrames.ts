/** Keep indexing and the first SVG paint in separate animation frames. */
export function openMapInFrames<T>(read: () => T, load: (document: T) => void, paint: () => void): () => void {
  let frame = requestAnimationFrame(index);
  function index() {
    const document = read();
    load(document);
    frame = requestAnimationFrame(() => {
      if (read() === document) paint();
      else index();
    });
  }
  return () => cancelAnimationFrame(frame);
}
