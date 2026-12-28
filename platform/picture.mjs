import sharp from "sharp";

/** What is wrong with a game's screenshot, or null. */
export async function pictureProblem(data, name) {
  const picture = await sharp(data, { limitInputPixels: 50_000_000 }).metadata().catch(() => null);
  if (!picture || !["png", "jpeg", "webp"].includes(picture.format)) return `${name} isn't a PNG, JPEG or WebP picture.`;
  if (picture.width < 800) return `${name} is ${picture.width} pixels wide; it needs at least 800.`;
  return null;
}
