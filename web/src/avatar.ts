export function defaultAvatarId(identifier: string): number {
  let hash = 0;
  for (let i = 0; i < identifier.length; i++) {
    hash = (hash * 31 + identifier.charCodeAt(i)) >>> 0;
  }
  return hash % 12 + 1;
}

export function avatarSrc(identifier: string, avatarId = defaultAvatarId(identifier)): string {
  return `/assets/avatars/whale-${String(avatarId).padStart(2, "0")}-v3.webp`;
}

export function hideFailedAvatar(image: { hidden: boolean }) {
  image.hidden = true;
}
