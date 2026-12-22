export function avatarSrc(identifier: string): string {
  let hash = 0;
  for (let i = 0; i < identifier.length; i++) {
    hash = (hash * 31 + identifier.charCodeAt(i)) >>> 0;
  }
  return `/assets/avatars/whale-${String(hash % 12 + 1).padStart(2, "0")}-v2.webp`;
}

export function hideFailedAvatar(image: { hidden: boolean }) {
  image.hidden = true;
}
