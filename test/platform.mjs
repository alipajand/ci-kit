/** What a test needs to start programs the same way on Linux, macOS and Windows. */

import { join } from "node:path";

const WINDOWS = process.platform === "win32";

/**
 * bash for the shell samples and snippets. On Windows that is Git for Windows' bash, named by its
 * path: the first bash.exe on PATH there can be WSL's, which can't run this Node or these paths.
 */
export const BASH = WINDOWS ? join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "bin", "bash.exe") : "bash";

/**
 * The variables a Windows program needs to start and find its own directories, for a test that
 * runs a program with an otherwise minimal environment: without TEMP and SystemRoot, Node's
 * os.tmpdir() is a relative path, and npm and git have no home. Empty elsewhere.
 */
export const SYSTEM_ENV = WINDOWS
  ? Object.fromEntries(
      [
        "SystemRoot",
        "windir",
        "SystemDrive",
        "TEMP",
        "TMP",
        "USERPROFILE",
        "HOMEDRIVE",
        "HOMEPATH",
        "APPDATA",
        "LOCALAPPDATA",
        "ProgramFiles",
        "ComSpec",
        "PATHEXT",
      ]
        .filter((name) => process.env[name] !== undefined)
        .map((name) => [name, process.env[name]])
    )
  : {};

/**
 * The file names of `names` this platform's file system can hold. Windows (NTFS) refuses control
 * characters such as a tab or a newline in a name, so a test that writes files there keeps the
 * rest (non-ASCII, spaces); git reads names the same way everywhere.
 */
export const onDisk = (names) => (WINDOWS ? names.filter((name) => !/[\u0000-\u001f]/.test(name)) : names);
