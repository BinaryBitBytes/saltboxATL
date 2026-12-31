import { open, readdir, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";

type JournalEntry = { path: string; backup: string | null };

/** Restore originals from an unfinished multi-file commit, then remove the journal. */
export async function replayCommitJournals(directory: string): Promise<void> {
  let names: string[] = [];
  try {
    names = await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const name of names) {
    if (!name.startsWith(".commit-") || !name.endsWith(".journal.json")) continue;
    const journalPath = path.join(directory, name);
    const entries = JSON.parse(await readFile(journalPath, "utf8")) as JournalEntry[];
    for (const entry of entries) {
      const resolved = path.resolve(entry.path);
      const root = path.resolve(directory);
      if (resolved !== root && !resolved.startsWith(root + path.sep)) {
        throw new Error("Commit journal path is outside the data directory.");
      }
      if (entry.backup != null) await writeFileAtomic(resolved, entry.backup);
      else await unlink(resolved).catch(() => undefined);
    }
    await unlink(journalPath).catch(() => undefined);
  }
}

/** Write a file by creating a sibling temp file, fsyncing, then renaming over the target. */
export async function writeFileAtomic(targetPath: string, contents: string): Promise<void> {
  const directory = path.dirname(targetPath);
  const tempPath = path.join(
    directory,
    `.${path.basename(targetPath)}.${process.pid}.${Date.now()}.tmp`,
  );
  const handle = await open(tempPath, "w");
  try {
    await handle.writeFile(contents, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(tempPath, targetPath);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

/** Stage every file, then rename them together. Restore originals if any rename fails. */
export async function commitFilesAtomic(
  files: Array<{ path: string; contents: string }>,
): Promise<void> {
  const staged: Array<{ path: string; tempPath: string; backup: string | null }> = [];
  try {
    for (const file of files) {
      const tempPath = `${file.path}.${process.pid}.${Date.now()}.tmp`;
      const handle = await open(tempPath, "w");
      try {
        await handle.writeFile(file.contents, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      let backup: string | null = null;
      try {
        backup = await readFile(file.path, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      staged.push({ path: file.path, tempPath, backup });
    }
    const journalPath = path.join(
      path.dirname(staged[0]?.path ?? "."),
      `.commit-${process.pid}-${Date.now()}.journal.json`,
    );
    await writeFileAtomic(
      journalPath,
      JSON.stringify(
        staged.map((file) => ({ path: file.path, backup: file.backup })),
      ),
    );
    const renamed: typeof staged = [];
    for (const file of staged) {
      await rename(file.tempPath, file.path);
      renamed.push(file);
    }
    const directories = new Set(staged.map((file) => path.dirname(file.path)));
    for (const directory of directories) {
      const handle = await open(directory, "r");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    }
    await unlink(journalPath).catch(() => undefined);
    void renamed;
  } catch (error) {
    for (const file of staged) {
      await unlink(file.tempPath).catch(() => undefined);
      if (file.backup != null) {
        await writeFileAtomic(file.path, file.backup).catch(() => undefined);
      } else {
        await unlink(file.path).catch(() => undefined);
      }
    }
    throw error;
  }
}
