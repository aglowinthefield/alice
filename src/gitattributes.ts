/**
 * Whether `merge=union` is a fair suggestion for `file`: prose and one-entry-per-line lists (`.md`, `.txt`,
 * `.gitignore`-style ignore files). On code, union keeps both sides of a clash and leaves code that is broken far from
 * the cause, so other files get no union suggestion.
 */
export function unionMergeSafe(file: string): boolean {
  const name = file.slice(file.lastIndexOf("/") + 1);
  return /\.(md|txt)$/i.test(name) || /^\.[\w-]*ignore$/.test(name);
}

/**
 * A `.gitattributes` line that sets `merge=union` for exactly `file` (a path from the repository root). The pattern is
 * anchored with a leading `/` so a root file does not also match same-named files in subdirectories, glob characters
 * are escaped so they match literally, and a path with whitespace, quotes or control characters is C-quoted, since an
 * unquoted space would end the pattern.
 */
export function unionMergeLine(file: string): string {
  const pattern = `/${file.replace(/[\\*?[\]]/g, "\\$&")}`;
  if (!/[\s"\x00-\x1f\x7f]/.test(file)) return `${pattern} merge=union`;
  const escapes: Record<string, string> = {
    "\\": "\\\\",
    '"': '\\"',
    "\t": "\\t",
    "\n": "\\n",
    "\r": "\\r",
  };
  const quoted = pattern.replace(
    /[\\"\x00-\x1f\x7f]/g,
    (char) =>
      escapes[char] ?? `\\${char.charCodeAt(0).toString(8).padStart(3, "0")}`,
  );
  return `"${quoted}" merge=union`;
}
