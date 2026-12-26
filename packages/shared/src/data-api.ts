import { type FieldKind } from "./app";

/**
 * M68-T1: the Data page's read, `GET /data`: every data type of every App of mine (Storm's own Apps have none), by
 * App, each with its fields, how many items it has, the Apps that use it (M66) and the pipelines that read or write it.
 * A resource by id, as a public API would give it; nothing of another user's.
 */
export interface DataTypesView {
  apps: DataAppView[];
}

export interface DataAppView {
  appId: string;
  /** Its title, for people. */
  app: string;
  acronym: string;
  types: DataTypeView[];
}

export interface DataTypeView {
  /** Its id; null only while it isn't kept yet (an App saved before its parts had ids). */
  typeId: string | null;
  /** Its acronym, as the App's text names it. */
  type: string;
  title: string;
  /** Its items, not removed. */
  count: number;
  /** Each made by me on a form, not by a pipeline. */
  mine: boolean;
  fields: DataFieldView[];
  /** My other Apps that read it through a use: the use's name there and the fields it reads. */
  usedBy: { appId: string; app: string; use: string; fields: string[] }[];
  /** The pipelines that read, write or watch it: its own App's, and those of the Apps that use it (`use`: through it). */
  pipelines: DataPipelineView[];
}

export interface DataFieldView {
  name: string;
  /** Its label, when the App gives one. */
  label?: string;
  kind: FieldKind;
  /** A list's: of ref or of text. */
  of?: "ref" | "text";
  /** A ref's: the type it points at (one of its App's, or a use's name). */
  to?: string;
  required: boolean;
  /** Set by me on a form. */
  mine: boolean;
  encrypted: boolean;
}

export interface DataPipelineView {
  pipelineId: string;
  name: string;
  /** The App it belongs to. */
  appId: string;
  app: string;
  how: ("reads" | "writes" | "watches")[];
  /** Read through this use of its App; absent: its own App's type. */
  use?: string;
}
