import { createHash } from "node:crypto";
import { EMBEDDING_FINGERPRINT, EMBEDDING_PROVIDER } from "../shared/embedding.ts";

const profile = `${EMBEDDING_FINGERPRINT}:provider=${EMBEDDING_PROVIDER}`;

/** Reuse only identical provider input bytes. Revision and location belong to the new projection. */
export function hashEmbeddingInput(text: string): string {
  return createHash("sha256").update(profile).update("\n").update(text).digest("hex");
}
