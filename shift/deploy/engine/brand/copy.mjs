// Rewrite copy before minification. Keep identifiers, storage keys, protocol tags,
// tool names and import paths intact, including @t3tools, t3-code and t3code:.
// Translations join the name to the next word: "T3-Server", "T3-tråden".
export const compound = /(?<![\w@/.-])T3-(?!INSIGHT|Mode)(?=\p{L}{3})/gu;
export default {
  name: "shift-copy",
  enforce: "pre",
  // Generated strings from GT and precompiled packages arrive after transform.
  renderChunk(code) {
    return code
      .replace(/T3[- ](Code|Chat|Connect|Tools)/g, "Lictory Shift")
      .replace(/T3 (?=threads?|server|environment|tool|stops|project|feedback)/g, "Shift ")
      .replace(compound, "Shift-")
      .replace(/t3\.codes\b/g, "workspace.invalid");
  },
  transform(code, id) {
    if (
      !/\/(apps\/web|packages)\//.test(id) ||
      id.includes("/node_modules/") ||
      !/\.(tsx?|json|css)$/.test(id)
    )
      return;
    return code
      .replace(/T3 (Code|Chat|Tools|Connect)/g, "Lictory Shift")
      .replace(/\bT3\b(?=[\s'"`.,!?:]|<\/)/g, "Shift")
      .replace(/(?:[\w-]+\.)*t3\.codes\b/g, "workspace.invalid")
      .replace(/github\.com\/(?:pingdotgg|t3dotgg)\/t3code/gi, "workspace.invalid")
      .replaceAll("oklch(0.982446 0.010114 325.653)", "#f2f3f5")
      .replaceAll("oklch(0.325698 0.116116 325.037)", "#111214")
      .replaceAll("oklch(0.591646 0.217985 0.584)", "#ba4614")
      .replaceAll("oklch(0.22813 0.020366 307.469)", "#17181b")
      .replaceAll("oklch(0.460685 0.185347 4.099)", "#ea6a2f");
  },
};
