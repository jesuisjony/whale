import { useRef, useState } from "react";
import { api } from "../api.js";
import { avatarSrc, defaultAvatarId, hideFailedAvatar } from "../avatar.js";

type AvatarProps = { identifier: string; avatarId?: number };

export function Avatar({ identifier, avatarId }: AvatarProps) {
  const src = avatarSrc(identifier, avatarId);
  return (
    <span className="avatar">
      <img key={src} src={src} alt="" width="40" height="40" onError={(event) => hideFailedAvatar(event.currentTarget)} />
    </span>
  );
}

type PickerProps = AvatarProps & { target: "account" | "wallet"; onSave: (id: number) => void };

export function AvatarPicker({ identifier, avatarId = defaultAvatarId(identifier), target, onSave }: PickerProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [status, setStatus] = useState<"idle" | "saving" | "failed">("idle");
  const saving = status === "saving";
  const label = `Change ${target} avatar`;

  async function select(id: number) {
    if (id !== avatarId) {
      setStatus("saving");
      const path = target === "account" ? "/api/me/avatar" : `/api/wallets/${identifier}/avatar`;
      try {
        const saved = await api<{ avatarId: number }>(path, { method: "POST", body: { avatarId: id } });
        onSave(saved.avatarId);
      } catch {
        setStatus("failed");
        return;
      }
    }
    dialog.current?.close();
  }

  return <>
    <button className="avatar-trigger" aria-haspopup="dialog" aria-label={label} title={label} onClick={() => {
      setStatus("idle");
      dialog.current?.showModal();
    }}>
      <Avatar identifier={identifier} avatarId={avatarId} />
      {target === "account" && "Change avatar"}
    </button>
    <dialog className="avatar-picker" ref={dialog} aria-label={label} onCancel={(event) => { if (saving) event.preventDefault(); }}>
      <h2>{label}</h2>
      <div className="avatar-options">
        {Array.from({ length: 12 }, (_, index) => {
          const id = index + 1;
          return <button key={id} aria-label={`Avatar ${id}`} aria-pressed={avatarId === id} disabled={saving} onClick={() => void select(id)}>
            <Avatar identifier={identifier} avatarId={id} />
          </button>;
        })}
      </div>
      {status === "failed" && <p className="error" role="alert">Couldn’t save your avatar. Try again.</p>}
      <button disabled={saving} onClick={() => dialog.current?.close()}>{saving ? "Saving…" : "Cancel"}</button>
    </dialog>
  </>;
}
