import {
  constants,
  type Stats,
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { homedir, platform } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

function ownerPrivate(stat: Stats, name: string) {
  if (
    (process.getuid && stat.uid !== process.getuid()) ||
    (stat.mode & 0o077) !== 0
  )
    throw new Error(`Journal ${name} needs owner-private permissions.`);
}
function missing(e: unknown, code: string) {
  return e instanceof Error && "code" in e && e.code === code;
}
/** One spelling per value, so that equal records hash and compare alike. */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key: string, item: unknown): unknown => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    if (
      Object.getPrototypeOf(item) !== Object.prototype &&
      Object.getPrototypeOf(item) !== null
    )
      throw new Error("Journal evidence must be plain JSON.");
    return Object.fromEntries(
      Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
  });
}
export function hash(value: unknown): string {
  return createHash("sha256").update(canonical(value)).digest("hex");
}
function directory(path: string, create: boolean): boolean {
  const parent = dirname(path);
  if (parent !== path && !directory(parent, create)) return false;
  let stat;
  try {
    stat = lstatSync(path);
  } catch (e) {
    if (!missing(e, "ENOENT")) throw e;
    if (!create) return false;
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (err) {
      if (!missing(err, "EEXIST")) throw err;
    }
    stat = lstatSync(path);
  }
  // macOS ships these root-owned links to /private.
  const systemAlias =
    platform() === "darwin" &&
    ["/var", "/tmp"].includes(path) &&
    stat.uid === 0;
  if (stat.isSymbolicLink() && !systemAlias)
    throw new Error("Journal path contains a symbolic link.");
  if (!systemAlias && !stat.isDirectory())
    throw new Error("Journal path requires a directory.");
  if (
    existsSync(join(path, ".git")) ||
    (existsSync(join(path, "HEAD")) && existsSync(join(path, "objects")))
  )
    throw new Error("Journal storage must be outside a Git repository.");
  return true;
}
function journalPath(override: string | undefined): string {
  const base =
    override ??
    process.env.DYNASTY_GM_JOURNAL_DIR ??
    join(
      process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"),
      "dynasty-gm",
      "journal",
    );
  if (!isAbsolute(base) || base.split(/[/\\]/u).includes(".."))
    throw new Error(
      "Journal directory must be an absolute path without traversal.",
    );
  return resolve(base);
}
function journalRoot(
  override: string | undefined,
  create: boolean,
): string | undefined {
  const root = journalPath(override);
  if (!directory(root, create)) return undefined;
  ownerPrivate(lstatSync(root), "directory");
  return root;
}
export function journalDirectory(
  override: string | undefined,
  scopeHash: string,
  create: boolean,
): string | undefined {
  const root = journalRoot(override, create);
  if (!root) return undefined;
  const folder = join(root, scopeHash);
  if (!directory(folder, create)) return undefined;
  ownerPrivate(lstatSync(folder), "directory");
  return folder;
}
/** Every name in a journal folder except the leftovers both logs ignore. */
export function listed(folder: string): string[] {
  return (
    readdirSync(folder)
      // A write that was interrupted leaves its temporary file.
      .filter((name) => !/^\.pending-[a-f0-9-]{36}$/u.test(name))
      // macOS adds these when the folder is opened in Finder or copied.
      .filter((name) => name !== ".DS_Store" && !name.startsWith("._"))
      .sort()
  );
}
export const isEntryName = (name: string): boolean =>
  /^[0-9a-f]{64}\.json$/u.test(name);
export function entries(folder: string): string[] {
  const names = listed(folder);
  if (!names.every(isEntryName))
    throw new Error("Unexpected file in journal scope.");
  return names;
}
/**
 * True when the journal root is missing or has no folders. An existing root
 * throws on unsafe permissions, places and links. A missing one holds nothing,
 * so where it would be is judged only when something is saved.
 */
export function journalIsEmpty(override: string | undefined): boolean {
  try {
    lstatSync(journalPath(override));
  } catch (e) {
    if (missing(e, "ENOENT")) return true;
    // journalRoot says what is wrong with anything else.
  }
  const root = journalRoot(override, false);
  return (
    !root ||
    !listed(root).some((name) => {
      const stat = lstatSync(join(root, name));
      // Reading that scope would refuse it, so it must not pass for empty.
      if (stat.isSymbolicLink())
        throw new Error("Journal path contains a symbolic link.");
      return stat.isDirectory();
    })
  );
}
export function readEntry(path: string): unknown {
  if (!lstatSync(path).isFile())
    throw new Error("Journal entry must be a regular file.");
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile())
      throw new Error("Journal entry must be a regular file.");
    ownerPrivate(stat, "file");
    return JSON.parse(readFileSync(fd, "utf8")) as unknown;
  } finally {
    closeSync(fd);
  }
}
/** Publish a fully written inode without replacing a competing writer's decision. */
export function publish(
  folder: string,
  name: string,
  contents: string,
  uncertain = "The decision may have been saved. Run the same command again to check. For a hand-entered trade, do it the same day.",
): boolean {
  const temp = join(folder, ".pending-" + randomUUID());
  let linked = false;
  try {
    const fd = openSync(temp, "wx", 0o600);
    try {
      try {
        writeFileSync(fd, contents);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      try {
        linkSync(temp, join(folder, name));
        linked = true;
      } catch (e) {
        if (missing(e, "EEXIST")) return false;
        throw e;
      }
      const dirFd = openSync(folder, "r");
      try {
        fsyncSync(dirFd);
      } finally {
        closeSync(dirFd);
      }
      return true;
    } finally {
      unlinkSync(temp);
    }
  } catch (e) {
    if (!linked) throw e;
    // The record is in place, so "failed" alone would be wrong. A second run
    // finds it, or writes it if it did not survive.
    throw new Error(uncertain, { cause: e });
  }
}
