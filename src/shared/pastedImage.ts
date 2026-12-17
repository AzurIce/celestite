const imageExtensions = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/webp", "webp"],
  ["image/gif", "gif"],
  ["image/bmp", "bmp"],
  ["image/avif", "avif"],
]);

export function pastedImageExtension(mime: string): string | undefined {
  return imageExtensions.get(mime);
}
