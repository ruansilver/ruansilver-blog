// workerd can expose a non-null, already-empty POST stream. Check actual
// emptiness with a bounded first read, rather than treating stream presence as
// content. A nonempty/slow stream is rejected without buffering its body.
export async function hasEmptyRequestBody(request) {
  if (!request.body) return true;
  const reader = request.body.getReader();
  let timer;
  try {
    const first = await Promise.race([
      reader.read(),
      new Promise((resolve) => { timer = setTimeout(() => resolve({ done: false }), 1000); }),
    ]);
    return first.done === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    reader.cancel().catch(() => {});
  }
}
