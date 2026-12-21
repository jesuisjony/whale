import { avatarSrc, hideFailedAvatar } from "../avatar.js";

export function Avatar({ identifier }: { identifier: string }) {
  const src = avatarSrc(identifier);
  return (
    <span className="avatar">
      <img key={src} src={src} alt="" width="40" height="40" onError={(event) => hideFailedAvatar(event.currentTarget)} />
    </span>
  );
}
