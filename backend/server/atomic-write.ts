import { open, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";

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
    await unlink(journalPath).catch(() => undefined);
    const directories = new Set(staged.map((file) => path.dirname(file.path)));
    for (const directory of directories) {
      const handle = await open(directory, "r");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    }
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
