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
import { randomUUID } from "node:crypto";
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
export function journalDirectory(
  override: string | undefined,
  scopeHash: string,
  create: boolean,
): string | undefined {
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
  const root = resolve(base);
  if (!directory(root, create)) return undefined;
  ownerPrivate(lstatSync(root), "directory");
  const folder = join(root, scopeHash);
  if (!directory(folder, create)) return undefined;
  ownerPrivate(lstatSync(folder), "directory");
  return folder;
}
export function entries(folder: string): string[] {
  return (
    readdirSync(folder)
      .filter((name) => !/^\.pending-[a-f0-9-]{36}$/u.test(name))
      // macOS adds these when the folder is opened in Finder or copied.
      .filter((name) => name !== ".DS_Store" && !name.startsWith("._"))
      .map((name) => {
        if (!/^[0-9a-f]{64}\.json$/u.test(name))
          throw new Error("Unexpected file in journal scope.");
        return name;
      })
      .sort()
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
    throw new Error(
      "The decision may have been saved. Run the same command again to check. For a hand-entered trade, do it the same day.",
      { cause: e },
    );
  }
}
