# Documents

R2-backed document upload, metadata, and served retrieval.

## invariants
- document bytes written once: A document's file is written once; no upload ticket opens for a document that already has its file.
  over: a second upload ticket and a second upload for a stored document
  via: document bytes written once
  because: Approving a document as public approves those bytes; different bytes need their own approval.
  crossing: agent-mcp -> storage
  entrances: none
  kinds: storage, revision
  checklist: scoped-reads dismissed: this rule governs writes
  checklist: encrypted-storage dismissed: bytes are stored in R2 as given
  checklist: key-rotation-compatibility dismissed: no keys
  checklist: input-validation dismissed: content types are judged at serving, by served-content inertness
  checklist: revision-preservation declared as document bytes written once
  checklist: commit-ordered-effects dismissed: the ticket is checked before any bytes are read
  checklist: durable-dispatch-intent dismissed: uploads are synchronous
  checklist: declared-target-coverage dismissed: there is one document store
  checklist: completion-evidence dismissed: the upload response reports the stored bytes
