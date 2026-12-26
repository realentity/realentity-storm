/** A file of a document (M74-T6b2): what an approved payload names, by its id and SHA-256. */
export interface DocumentFileView {
  documentFileId: string;
  filename: string;
  mime: string;
  size: number;
  sha256: string;
  dateCreated: string;
}

/**
 * A stored document (M10). M74-T6b2: its identity: a pipeline names it by its acronym (never changed), people by its
 * title; its current file, or null when removed.
 */
export interface DocumentView {
  documentId: string;
  acronym: string;
  title: string;
  file: DocumentFileView | null;
}
