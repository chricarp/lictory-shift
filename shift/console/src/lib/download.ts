export function download(name: string, content: Blob) {
  const url = URL.createObjectURL(content);
  Object.assign(document.createElement("a"), { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** For a spreadsheet, which would run a text that starts like a formula. */
export const csv = (rows: readonly (readonly (string | number | null)[])[]) =>
  rows
    .map((row) =>
      row
        .map((value) => {
          if (typeof value !== "string") return value ?? "";
          const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
          return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
        })
        .join(","),
    )
    .join("\r\n") + "\r\n";
