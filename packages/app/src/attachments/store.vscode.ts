import type { AttachmentStore } from "@/attachments/types";
import { createDesktopAttachmentBridge } from "@/desktop/attachments/desktop-attachment-bridge";
import { createDesktopAttachmentStore } from "@/desktop/attachments/desktop-attachment-store";

let attachmentStorePromise: Promise<AttachmentStore> | null = null;

async function createAttachmentStore(): Promise<AttachmentStore> {
  // VS Code has no IndexedDB-backed origin storage; attachments live in
  // VS Code-managed storage through the desktop attachment bridge.
  return createDesktopAttachmentStore(createDesktopAttachmentBridge());
}

export async function getAttachmentStore(): Promise<AttachmentStore> {
  if (!attachmentStorePromise) {
    attachmentStorePromise = createAttachmentStore();
  }
  return await attachmentStorePromise;
}

/** Test-only hook to inject a deterministic store implementation. */
export function __setAttachmentStoreForTests(store: AttachmentStore | null): void {
  attachmentStorePromise = store ? Promise.resolve(store) : null;
}
