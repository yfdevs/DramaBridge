/** Release this task's local material protection without deleting local/cloud files. */
export function releaseLocalMaterial(resource: unknown): void {
  if (resource && typeof resource === "object" && "releaseLocalMaterial" in resource && typeof resource.releaseLocalMaterial === "function") {
    resource.releaseLocalMaterial();
  }
}
export function attachLocalMaterialRelease<T extends object>(resource: T, release: () => void): T {
  let released = false;
  return Object.defineProperty({ ...resource }, "releaseLocalMaterial", { value: () => {
    if (released) return;
    released = true;
    release();
  } });
}

