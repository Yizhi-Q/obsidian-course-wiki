export const vaultPath = (path: string) => path.replaceAll("\\", "/");
export const basename = (path: string) => path.slice(path.lastIndexOf("/") + 1);
export const dirname = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));

export function hasControlCharacters(text: string) {
  for (let index = 0; index < text.length; index++) {
    if (text.charCodeAt(index) <= 0x1f) return true;
  }
  return false;
}

export function safeParts(path: string) {
  const parts = vaultPath(path).split("/");
  if (path.includes(":") || hasControlCharacters(path) || parts.some(part => !part || part === "." || part === "..")) {
    throw new Error("Invalid vault-relative path");
  }
  return parts;
}

export const relativePath = (path: string) => safeParts(path).join("/");

export const vaultRootId = ".";
export const coursePrefix = (course: string) => course === vaultRootId ? "" : `${course}/`;
export const wikiDirectory = (course: string) => `${coursePrefix(course)}Wiki`;
export const rootWikiDirectory = wikiDirectory(vaultRootId);

export function relativeLink(source: string, target: string) {
  const parent = dirname(source);
  const parts = parent ? parent.split("/") : [];
  for (const part of target.split("/")) {
    if (!part || part === ".") continue;
    if (part === ".." && parts.length && parts.at(-1) !== "..") parts.pop();
    else parts.push(part);
  }
  return parts.join("/");
}

// Win32 resolves device names and strips trailing periods and spaces.
export function windowsSegment(name: string) {
  return !(/[<>:"|?*]|[. ]$/.test(name) ||
    /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/i.test(name));
}
