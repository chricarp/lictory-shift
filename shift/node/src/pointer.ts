/** Git LFS keeps large files beside git: the repository has a pointer with the content's hash and size. */
export type Pointer = { oid: string; size: number };
/** Longer files are never pointers. */
export const MAX_POINTER = 1024;
const pointer =
  /^version https:\/\/git-lfs\.github\.com\/spec\/v1\n(?:ext-\d-[^\n]+\n)*oid sha256:([0-9a-f]{64})\nsize (\d{1,15})\n$/;
export function readPointer(text: string): Pointer | null {
  const found = text.match(pointer);
  return found && { oid: found[1]!, size: Number(found[2]) };
}
/** In a mirror: large files on their way from the host. */
export const INCOMING = "lfs/incoming";
/** And those that are here. */
export const OBJECTS = "lfs/objects";
