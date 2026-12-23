import { createHash, createPublicKey, randomBytes } from "node:crypto";
import { encodeCbor, type CborValue } from "./cbor.js";
import type { GatewayConfig } from "./config.js";
import { relyingParty } from "./passkeys.js";
import type { RootAuthenticator } from "./turnkey.js";

export function existingAuthenticator(config: Pick<GatewayConfig, "publicUrl">, credentialId: string, spki: Buffer, name: string): RootAuthenticator {
  const { rpId, origin } = relyingParty(config);
  const key = createPublicKey({ key: spki, format: "der", type: "spki" }).export({ format: "jwk" });
  if (key.crv !== "P-256" || !key.x || !key.y) throw new Error("Expected a P-256 passkey");
  const cose = new Map<number, CborValue>([
    [1, 2], [3, -7], [-1, 1],
    [-2, Buffer.from(key.x, "base64url")],
    [-3, Buffer.from(key.y, "base64url")],
  ]);
  const id = Buffer.from(credentialId, "base64url");
  const length = Buffer.alloc(2);
  length.writeUInt16BE(id.length);
  const flags = 0x01 | 0x04 | 0x40;
  const authData = Buffer.concat([
    createHash("sha256").update(rpId).digest(), Buffer.from([flags]),
    Buffer.alloc(4), Buffer.alloc(16), length, id, encodeCbor(cose),
  ]);
  const attestation = new Map<string, CborValue>([["fmt", "none"], ["attStmt", new Map()], ["authData", authData]]);
  const challenge = randomBytes(32).toString("base64url");
  return {
    name, challenge, credentialId, transports: [],
    clientDataJson: Buffer.from(JSON.stringify({ type: "webauthn.create", challenge, origin, crossOrigin: false })).toString("base64url"),
    attestationObject: encodeCbor(attestation).toString("base64url"),
  };
}
