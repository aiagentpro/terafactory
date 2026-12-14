// Reading and checking a file before it is sent: the archives a project starts from
// and the code pages the server decodes.

// The code pages the server reads (the server's code page table), as a person knows them.
export const CODE_PAGES: readonly (readonly [string, string])[] = [
  ["utf-8", "Already text (UTF-8 or ASCII)"], ["IBM-037", "EBCDIC IBM-037 (US, Canada)"], ["IBM-1140", "EBCDIC IBM-1140 (037 with the euro)"],
  ["IBM-500", "EBCDIC IBM-500 (international)"], ["IBM-273", "EBCDIC IBM-273 (Germany, Austria)"],
];

/** An upload's largest size, as the server holds it (the server's upload limit). */
export const MAX_UPLOAD_MB = 50;

/** Why `file` cannot be sent, or null: checked before its bytes are read, so a large file is refused at once. */
export function uploadRefusal(file: File, archiveOnly: boolean): string | null {
  if (file.size > MAX_UPLOAD_MB * 1024 * 1024) return `${file.name} is ${Math.ceil(file.size / 1024 / 1024)} MB; an upload is at most ${MAX_UPLOAD_MB} MB: send it in several`;
  if (archiveOnly && !ARCHIVE.test(file.name)) return `${file.name} is not a zip, tar or tar.gz: export the libraries as one archive of their members`;
  return null;
}

/** The archives a project starts from. */
export const ARCHIVE = /\.(zip|tar|tar\.gz|tgz)$/i;
export const ARCHIVE_ACCEPT = ".zip,.tar,.tar.gz,.tgz";

export const base64 = async (file: File): Promise<string> => {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
