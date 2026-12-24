/** Joins class names. Components never pass conflicting ones, so nothing needs to merge them. */
export const cn = (...names: (string | false | null | undefined)[]) =>
  names.filter(Boolean).join(" ");
