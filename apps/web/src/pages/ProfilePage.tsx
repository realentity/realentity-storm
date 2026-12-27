import { acronymFromTitle, type DocumentView } from "@realentity/storm-shared";
import { IconDownload, IconTrash, IconUpload } from "@tabler/icons-react";
import { useEffect, useState, type FormEvent } from "react";
import { toast } from "react-toastify";
import { FactsCard } from "../components/FactsCard";
import { Empty, ErrorAlert, Loading, PageHeader } from "../components/ui";
import { api } from "../lib/endpoints";
import { formatDateTime } from "../lib/format";
import { useAction, useLoad } from "../lib/use-load";

/**
 * What application forms are filled from (M10, M15): the profile (browser.mapForm proposes every value from it, and
 * nothing it doesn't state), the facts (answers the user gave or approved) and the documents (a pipeline attaches a CV
 * by its acronym, M74-T6b2; at the gate others can be attached).
 */
export function ProfilePage() {
  return (
    <>
      <PageHeader title="Profile" pretitle="For application forms" />
      <div className="row g-3">
        <div className="col-lg-6">
          <About />
        </div>
        <div className="col-lg-6 d-flex flex-column gap-3">
          <FactsCard />
          <Documents />
        </div>
      </div>
    </>
  );
}

function About() {
  const settings = useLoad(() => api.settings.get(), []);
  const [text, setText] = useState("");
  useEffect(() => setText(settings.data?.profile ?? ""), [settings.data?.profile]);
  const action = useAction();
  const save = async (event: FormEvent) => {
    event.preventDefault();
    const saved = await action.run(() => api.settings.update({ profile: text }));
    if (saved) toast.success("Profile saved");
  };
  return (
    <form className="card" onSubmit={(e) => void save(e)}>
      <div className="card-header">
        <h3 className="card-title">About you</h3>
      </div>
      <div className="card-body">
        <ErrorAlert error={settings.error ?? action.error} />
        <textarea
          className="form-control"
          rows={14}
          value={text}
          onChange={(e) => setText(e.target.value)}
          aria-label="About you"
          placeholder={"Name: …\nEmail: …\nPhone: …\nLinkedIn: …\nLives in: …\nNotice period: 1 month\nSalary expectation: …\nOpen to: remote, hybrid"}
        />
        <div className="form-hint">
          Forms are filled only from this and the posting: a question it doesn't answer stays empty for you to fill at the gate.
        </div>
      </div>
      <div className="card-footer text-end">
        <button type="submit" className="btn btn-primary" disabled={action.busy || !settings.data}>
          Save
        </button>
      </div>
    </form>
  );
}

function Documents() {
  const documents = useLoad(() => api.documents.list(), []);
  const [title, setTitle] = useState("");
  const [acronym, setAcronym] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const upload = useAction();
  const remove = useAction();
  const proposed = acronymFromTitle(title) ?? "cv_main";

  // M74-T6b2: a new document: its title, its acronym as chosen or made from the title.
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!file) return;
    const saved = await upload.run(() => api.documents.upload({ title: title.trim(), ...(acronym.trim() ? { acronym: acronym.trim() } : {}) }, file));
    if (!saved) return;
    toast.success(`Saved ${saved.title}`);
    setFile(null);
    setTitle("");
    setAcronym("");
    (event.target as HTMLFormElement).reset();
    documents.reload();
  };
  // M74-T6b2: a new file for a document (by its acronym): the one before stays for what was approved with it.
  const replace = async (document: DocumentView, next: File) => {
    const saved = await upload.run(() => api.documents.upload({ acronym: document.acronym }, next));
    if (!saved) return;
    toast.success(`Saved a new file for ${saved.title}`);
    documents.reload();
  };
  const drop = async (document: DocumentView) => {
    // M73-T5: a removal asks first.
    if (!window.confirm(`Remove ${document.title}? A step that attaches it fails until a file is uploaded for it again.`)) return;
    const done = await remove.run(async () => {
      await api.documents.remove(document.acronym);
      return true;
    });
    if (done) documents.reload();
  };

  return (
    <div className="card">
      <div className="card-header">
        <h3 className="card-title">Documents</h3>
      </div>
      <div className="card-body">
        <ErrorAlert error={documents.error ?? upload.error ?? remove.error} />
        <form className="row g-2 mb-3" onSubmit={(e) => void submit(e)}>
          <div className="col-sm-6">
            <input className="form-control" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="CV (main)" aria-label="Title" required />
          </div>
          <div className="col-sm-6">
            <input className="form-control" value={acronym} onChange={(e) => setAcronym(e.target.value)} placeholder={proposed} aria-label="Acronym" />
          </div>
          <div className="col-sm-8">
            <input type="file" className="form-control" accept=".pdf,.docx,.odt" onChange={(e) => setFile(e.target.files?.[0] ?? null)} aria-label="File" />
          </div>
          <div className="col-sm-4">
            <button type="submit" className="btn btn-primary w-100" disabled={!file || !title.trim() || upload.busy}>
              <IconUpload size={16} className="me-1" />
              Upload
            </button>
          </div>
          <div className="form-hint">
            PDF, DOCX or ODT. A pipeline attaches one by its acronym (<code>cv: {acronym.trim() || proposed}</code>), which never changes; a new
            file for it replaces the one before, and applications approved before keep the file they had.
          </div>
        </form>
        {!documents.data && documents.loading && <Loading />}
        {documents.data?.length === 0 && <Empty>No documents yet. Upload your CV as cv_main.</Empty>}
        {documents.data && documents.data.length > 0 && (
          <div className="list-group" data-testid="documents">
            {documents.data.map((d) => (
              <div key={d.documentId} className="list-group-item d-flex align-items-center gap-2">
                <div className="flex-fill overflow-hidden">
                  <strong>{d.title}</strong> <code data-testid="document-acronym">{d.acronym}</code>{" "}
                  <span className="text-truncate">{d.file?.filename}</span>
                  {d.file && (
                    <div className="small text-secondary">
                      {Math.ceil(d.file.size / 1024)} KB · {formatDateTime(d.file.dateCreated)}
                    </div>
                  )}
                </div>
                <label className="btn btn-icon mb-0" title="Upload a new file">
                  <IconUpload size={16} />
                  <input
                    type="file"
                    className="d-none"
                    accept=".pdf,.docx,.odt"
                    aria-label={`New file for ${d.title}`}
                    disabled={upload.busy}
                    onChange={(e) => {
                      const next = e.target.files?.[0];
                      e.target.value = "";
                      if (next) void replace(d, next);
                    }}
                  />
                </label>
                {d.file && (
                  <a className="btn btn-icon" href={api.documents.fileUrl(d.file.documentFileId)} title="Download">
                    <IconDownload size={16} />
                  </a>
                )}
                <button type="button" className="btn btn-icon btn-ghost-danger" title="Remove" disabled={remove.busy} onClick={() => void drop(d)}>
                  <IconTrash size={16} />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
